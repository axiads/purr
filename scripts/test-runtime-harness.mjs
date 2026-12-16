// Unit tests for the row-30 runtime harness helpers (scripts/runtime-harness.mjs):
// the private-HOME helpers, the child environment, the own-children-only stop
// and the free-port picker. Row 39 adds spawnFakeServer: the helper that
// spawns a fake on its ephemeral port and resolves the ACTUAL port from the
// "PURR_FAKE_READY <name> <port>" line the fakes print.
//
// Usage: node scripts/test-runtime-harness.mjs
//
// Positive controls required by row 30: a FOREIGN process named purr (node
// started through a symlink named purr, outside the tracker) must survive
// stopTracked, while the tracked child of the same suite dies. Without the
// foreign-process control the own-children-only check could pass forever by
// killing nothing at all.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as connectTcp, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  appEnv,
  attributeConnection,
  createPrivateHome,
  createProcessTracker,
  findClientSocketInode,
  pickFreePort,
  pidAlive,
  processTreePids,
  removePrivateHome,
  runTreeRoots,
  spawnFakeServer,
} from './runtime-harness.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  if (!ok) failures++;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- private HOME ----
const h1 = createPrivateHome('purr-test-harness-');
const h2 = createPrivateHome('purr-test-harness-');
check('private home: created under the OS temp dir with the prefix', h1.startsWith(join(tmpdir(), 'purr-test-harness-')) && existsSync(h1), h1);
check('private home: two runs get two different homes', h1 !== h2);
check('private home: .config exists inside it for XDG_CONFIG_HOME', existsSync(join(h1, '.config')));
writeFileSync(join(h1, 'purr-data.json'), '{}');
removePrivateHome(h1);
check('private home: removed with everything under it', !existsSync(h1));
removePrivateHome(h2);
check('private home: removing a missing home is a no-op', (() => { try { removePrivateHome('/nonexistent/purr-harness'); return true; } catch { return false; } })());
check('private home: removing undefined is a no-op', (() => { try { removePrivateHome(undefined); return true; } catch { return false; } })());

// ---- child environment ----
const baseEnv = { HOME: '/real/home', ELECTRON_RUN_AS_NODE: '1', PATH: '/usr/bin' };
const env = appEnv('/tmp/fake-home', baseEnv);
check('app env: PURR_TEST_HIDDEN=1 is set for every app instance', env.PURR_TEST_HIDDEN === '1');
check('app env: HOME is the private home, whatever the caller had', env.HOME === '/tmp/fake-home');
check('app env: XDG_CONFIG_HOME is inside the private home', env.XDG_CONFIG_HOME === '/tmp/fake-home/.config');
check('app env: ELECTRON_RUN_AS_NODE removed (the binary must not run as plain node)', env.ELECTRON_RUN_AS_NODE === undefined);
check('app env: the caller env object is not mutated', baseEnv.HOME === '/real/home' && baseEnv.ELECTRON_RUN_AS_NODE === '1');
check('app env: other variables pass through', env.PATH === '/usr/bin');

// ---- own children only, with the foreign-purr positive control ----
const tracker = createProcessTracker();
const scratch = mkdtempSync(join(tmpdir(), 'purr-harness-scratch-'));
let foreignPid = null;
try {
  // a foreign process NAMED purr, started outside the tracker, so a name-based
  // kill (pkill purr, a /proc comm or cmdline scan) would catch it. It is node
  // executed through a symlink named purr that also sets process.title to
  // purr: node renames its main thread (comm "MainThread") at startup, and the
  // title sets comm and cmdline back to purr. Not a copy of /bin/sleep: on
  // distributions with a multicall coreutils (uutils on recent Ubuntu,
  // busybox) that binary dispatches on its own name, so a copy named purr
  // exits at once ("function/utility not found") and the control is dead.
  const foreignBin = join(scratch, 'purr');
  symlinkSync(process.execPath, foreignBin);
  const foreign = spawn(foreignBin, ['-e', "process.title = 'purr'; setTimeout(() => {}, 60000)"], { stdio: ['ignore', 'ignore', 'pipe'] });
  foreignPid = foreign.pid;
  let foreignExit = '';
  let foreignErr = '';
  foreign.stderr.setEncoding('utf8');
  foreign.stderr.on('data', (d) => { foreignErr += d; });
  foreign.on('exit', (code, signal) => { foreignExit = `exited code=${code} signal=${signal}`; });
  await sleep(150);
  const foreignDetail = () => [String(foreignPid), foreignExit, foreignErr.trim()].filter(Boolean).join(' ');
  check('positive control: the foreign process named purr is running', pidAlive(foreignPid), foreignDetail());
  if (process.platform === 'linux') {
    let comm = '';
    for (let i = 0; i < 40 && comm !== 'purr'; i++) {
      try { comm = readFileSync(`/proc/${foreignPid}/comm`, 'utf8').trim(); } catch { break; }
      if (comm !== 'purr') await sleep(50);
    }
    check('positive control: the foreign process is really named purr (/proc comm)', comm === 'purr', comm || foreignDetail());
  }

  // the tracked children of the suite: one app, one fake
  const appChild = tracker.spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { tag: 'app' });
  const fakeChild = tracker.spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { tag: 'fake' });
  await sleep(150);
  check('tracker: appPids() is the set of its own children, not a name scan',
    tracker.pids().includes(appChild.pid) && tracker.pids().includes(fakeChild.pid) && !tracker.pids().includes(foreignPid));
  check('tracker: pids(tag) narrows to one tag', tracker.pids('app').length === 1 && tracker.pids('app')[0] === appChild.pid);

  // stopping the app tag must leave the fake child AND the foreign purr alive
  const stoppedApp = await tracker.stopTracked('app');
  check('own children only: stopTracked("app") killed the tracked app child', stoppedApp && !pidAlive(appChild.pid));
  await sleep(150);
  check('positive control: the foreign process named purr was NOT killed', pidAlive(foreignPid), foreignDetail());
  check('own children only: an untagged sibling (the fake) survives the stop', pidAlive(fakeChild.pid));

  const stoppedAll = await tracker.stopTracked();
  check('own children only: stopTracked() with no tag kills the rest of the children', stoppedAll && !pidAlive(fakeChild.pid));

  // review 1 (S3): a tracked child that node already reaped may have its PID
  // reused by a foreign process. Simulated here by tracking a reaped child
  // record whose PID is the foreign purr's: stopping must not signal it (the
  // old single-PID fallback did), and the record is forgotten.
  const reuse = createProcessTracker();
  reuse.track({ pid: foreignPid, exitCode: 0, signalCode: null }, 'app');
  const reuseStopped = await reuse.stopTracked('app', { timeoutMs: 1000 });
  await sleep(150);
  check('pid reuse: stopTracked never signals a reaped child\'s PID now held by a foreign purr', reuseStopped && pidAlive(foreignPid), foreignDetail());
  check('pid reuse: the reaped record is forgotten', reuse.pids('app').length === 0);
  // positive control: an un-reaped record of the same PID IS signalled (the
  // check above is not passing because the tracker signals nothing)
  const ctl = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await sleep(150);
  const ctlTracker = createProcessTracker();
  ctlTracker.track(ctl, 'app');
  await ctlTracker.stopTracked('app', { timeoutMs: 3000 });
  await sleep(100);
  check('pid reuse: positive control - a live, non-detached tracked child is still stopped', !pidAlive(ctl.pid));
} finally {
  await tracker.stopTracked();
  if (foreignPid && pidAlive(foreignPid)) {
    try { process.kill(foreignPid); } catch { /* gone */ }
  }
  rmSync(scratch, { recursive: true, force: true });
}

// ---- free port ----
const p1 = await pickFreePort();
check('free port: pickFreePort returns an integer in the unprivileged range', Number.isInteger(p1) && p1 > 1023 && p1 < 65536, String(p1));
// the port it returns must be bindable right after (the picker closes its probe)
const rebind = await new Promise((resolve) => {
  const srv = createServer();
  srv.once('error', () => resolve(false));
  srv.listen(p1, '127.0.0.1', () => srv.close(() => resolve(true)));
});
check('free port: the picked port is free (bindable immediately after)', rebind);
// positive control: a port that IS held must not come back from the picker
const holder = createServer();
await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
const heldPort = holder.address().port;
const picked = [];
for (let i = 0; i < 5; i++) picked.push(await pickFreePort());
check('free port: positive control - a held port is never returned', !picked.includes(heldPort), `held=${heldPort} picked=${picked.join(',')}`);
holder.close();

// ---- row 39: spawnFakeServer ----
{
  const t39 = createProcessTracker();
  const scratch39 = mkdtempSync(join(tmpdir(), 'purr-harness-fake-'));
  const harnessDir = fileURLToPath(new URL('.', import.meta.url));
  try {
    // an inline fake that listens on port 0 and reports like the real fakes
    const inlineFake = join(scratch39, 'inline-fake.mjs');
    writeFileSync(inlineFake, [
      "import { createServer } from 'node:net';",
      "const srv = createServer();",
      "srv.listen(0, '127.0.0.1', () => {",
      "  console.log(`PURR_FAKE_READY inline-fake ${srv.address().port}`);",
      "});",
    ].join('\n'));
    const { child, name, port } = await spawnFakeServer(t39, process.execPath, [inlineFake], { tag: 'fake' });
    check('spawnFakeServer: resolves the reported name and the actual ephemeral port', name === 'inline-fake' && Number.isInteger(port) && port > 0, `${name}:${port}`);
    const reachable = await new Promise((resolve) => {
      const tcp = connectTcp({ host: '127.0.0.1', port });
      tcp.once('connect', () => { tcp.destroy(); resolve(true); });
      tcp.once('error', () => resolve(false));
    });
    check('spawnFakeServer: the reported port is the one the fake bound (connectable)', reachable, String(port));
    check('spawnFakeServer: the child is tracked like every other process of the run', t39.pids('fake').includes(child.pid), String(child.pid));
    // positive control with a REAL fake: it listens on port 0 and answers
    const real = await spawnFakeServer(t39, process.execPath, [join(harnessDir, 'fake-fetch-server.mjs')], { tag: 'fake' });
    const body = await fetch(`http://127.0.0.1:${real.port}/`, { signal: AbortSignal.timeout(2000) }).then((r) => r.text()).catch(() => '');
    check('positive control: the real fake-fetch-server reports and serves on its ephemeral port', body === 'fake-fetch-server ok', `${real.port}: ${body}`);
    // negative: a script that exits without reporting must reject, not hang
    const quiet = join(scratch39, 'quiet.mjs');
    writeFileSync(quiet, 'process.exit(3);\n');
    let exitedErr = null;
    try { await spawnFakeServer(t39, process.execPath, [quiet], { tag: 'fake' }); } catch (e) { exitedErr = e; }
    check('spawnFakeServer: a script that exits without reporting rejects', exitedErr !== null && /exited before reporting/.test(exitedErr.message), String(exitedErr?.message));
    // negative: a script that stays silent must reject on the timeout
    const silent = join(scratch39, 'silent.mjs');
    writeFileSync(silent, 'setInterval(() => {}, 1000);\n');
    let silentErr = null;
    try { await spawnFakeServer(t39, process.execPath, [silent], { tag: 'fake', timeoutMs: 400 }); } catch (e) { silentErr = e; }
    check('spawnFakeServer: a silent script rejects on the timeout', silentErr !== null && /did not report its port/.test(silentErr.message), String(silentErr?.message));
  } finally {
    await t39.stopTracked();
    rmSync(scratch39, { recursive: true, force: true });
  }
}

// ---- pidAlive ----
check('pidAlive: our own process is alive', pidAlive(process.pid));
const deadCheck = await new Promise((resolve) => {
  const c = spawn('/bin/true', [], { stdio: 'ignore' });
  c.on('exit', () => setTimeout(() => resolve(!pidAlive(c.pid)), 100));
});
check('pidAlive: a dead child reports dead', deadCheck);

// ---- row 39 (owner answer 1): connection attribution, fail-closed ----
// A connection to a dummy listener is FOREIGN only when its client socket
// inode is positively found in the fd table of a process OUTSIDE this run's
// process tree; everything unattributable counts as the run's. The controls
// below hold real sockets and walk real /proc: the PPid tree walk (a child
// and its child), the suite verdicts (the run's own socket, a descendant's),
// the foreign verdict (a socket outside the given roots, naming the holder)
// and the fail-closed verdict (an inode no process holds).

const attrServer = createServer();
await new Promise((r) => attrServer.listen(0, '127.0.0.1', r));
const attrPort = attrServer.address().port;

// 1. the PPid walk: a spawned child and ITS child are both in the tree
const treeChild = spawn(process.execPath, ['-e', [
  "const { spawn } = require('child_process');",
  "console.log('CHILD ' + process.pid);",
  "const gc = spawn(process.execPath, ['-e', \"console.log('GC ' + process.pid); setTimeout(() => process.exit(0), 15000)\"], { stdio: 'inherit' });",
  "process.on('SIGTERM', () => { try { gc.kill('SIGKILL'); } catch { /* gone */ } process.exit(0); });",
].join('\n')], { stdio: ['ignore', 'pipe', 'ignore'] });
const treePids = await new Promise((resolve) => {
  let buf = '';
  treeChild.stdout.setEncoding('utf8');
  treeChild.stdout.on('data', (d) => {
    buf += d;
    const c = /CHILD (\d+)/.exec(buf);
    const g = /GC (\d+)/.exec(buf);
    if (c && g) resolve({ child: Number(c[1]), grandchild: Number(g[1]) });
  });
});
{
  const tree = processTreePids([process.pid]);
  check('processTreePids: a spawned child and its child are both in the run tree (positive control for the PPid walk)',
    tree.has(treePids.child) && tree.has(treePids.grandchild), `child ${treePids.child}, grandchild ${treePids.grandchild}`);
  const treeOfChild = processTreePids([treePids.child]);
  check('processTreePids: rooted at the child, its child is in and the test process is not',
    treeOfChild.has(treePids.grandchild) && !treeOfChild.has(process.pid),
    `tree ${[...treeOfChild].join(',')}`);
}
treeChild.kill('SIGTERM'); // its handler kills the grandchild too

// 2. the run's own socket attributes to the run (suite)
// (the accept listener is registered BEFORE the client connects: the server's
// 'connection' event can fire before the client's 'connect' one)
{
  const acceptedP = new Promise((r) => attrServer.once('connection', r));
  const client = connectTcp(attrPort, '127.0.0.1');
  await new Promise((r) => client.once('connect', r));
  const accepted = await acceptedP;
  const inode = findClientSocketInode(client.localPort, attrPort);
  check('findClientSocketInode: resolves the client socket inode of a live connection',
    typeof inode === 'string' && /^\d+$/.test(inode), String(inode));
  const verdict = attributeConnection(inode, [process.pid]);
  check('attributeConnection: a socket of the run tree itself attributes to the run (suite)',
    verdict.verdict === 'suite' && verdict.pid === process.pid, JSON.stringify(verdict));
  try { accepted.destroy(); client.destroy(); } catch { /* gone */ }
}

// 3. a descendant's socket attributes to the run; the same socket outside
//    the given roots attributes foreign and names the holder
{
  const acceptedP = new Promise((r) => attrServer.once('connection', r)); // before the child connects
  const child = spawn(process.execPath, ['-e', [
    "const net = require('net');",
    `const s = net.connect(${attrPort}, '127.0.0.1');`,
    "s.on('connect', () => { console.log('READY'); setInterval(() => {}, 1000); });",
  ].join('\n')], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => child.stdout.once('data', (d) => { if (/READY/.test(d.toString())) r(); }));
  const accepted = await acceptedP;
  const inode = findClientSocketInode(accepted.remotePort, attrPort);
  const verdict = attributeConnection(inode, [process.pid]);
  check('attributeConnection: a descendant of the tree root attributes to the run (suite), not foreign',
    verdict.verdict === 'suite' && verdict.pid === child.pid, JSON.stringify(verdict));
  const foreign = attributeConnection(inode, []);
  check('attributeConnection: the same socket outside the given roots attributes foreign and names the process',
    foreign.verdict === 'foreign' && foreign.pid === child.pid, JSON.stringify(foreign));
  try { accepted.destroy(); child.kill('SIGKILL'); } catch { /* gone */ }
}

// 4. fail-closed: an inode no process holds counts as the run's
{
  const verdict = attributeConnection('4294967294', [process.pid]);
  check('attributeConnection: an unattributable connection counts as the run (suite) - fail closed',
    verdict.verdict === 'suite', JSON.stringify(verdict));
}

// 4b. (row 39 review) the harness process is part of the run: a connection
//     the harness itself makes (a leftover fixed default-port URL in a check)
//     attributes to the run through runTreeRoots, even with no tracked child
//     alive; rooted only at the tracked children it would read as foreign.
{
  const emptyTracker = createProcessTracker();
  const roots = runTreeRoots(emptyTracker);
  check('runTreeRoots: the harness process itself is a root of the run tree',
    roots.includes(process.pid), JSON.stringify(roots));
  const acceptedP = new Promise((r) => attrServer.once('connection', r));
  const client = connectTcp(attrPort, '127.0.0.1');
  await new Promise((r) => client.once('connect', r));
  const accepted = await acceptedP;
  const inode = findClientSocketInode(client.localPort, attrPort);
  const withRoots = attributeConnection(inode, runTreeRoots(emptyTracker));
  const childrenOnly = attributeConnection(inode, emptyTracker.pids());
  check('attributeConnection: the harness\'s own connection is the run\'s (suite) with runTreeRoots',
    withRoots.verdict === 'suite' && withRoots.pid === process.pid, JSON.stringify(withRoots));
  check('attributeConnection: control - rooted only at the tracked children, the same socket reads as foreign',
    childrenOnly.verdict === 'foreign' && childrenOnly.pid === process.pid, JSON.stringify(childrenOnly));
  try { accepted.destroy(); client.destroy(); } catch { /* gone */ }
}
{
  const vr = readFileSync(new URL('./verify-runtime.mjs', import.meta.url), 'utf8');
  const calls = [...vr.matchAll(/attributeConnection\(([^)]*\)?)\)/g)].map((m) => m[1]);
  check('verify-runtime: every dummy attribution is rooted at runTreeRoots(tracker) (harness included)',
    calls.length >= 1 && calls.every((a) => /runTreeRoots\(tracker\)/.test(a)), JSON.stringify(calls));
}

// 5. no connection on the port: no entry, no inode
{
  const inode = findClientSocketInode(1, attrPort); // port 1: nothing connects there
  check('findClientSocketInode: no entry for a port nothing connects to (null)', inode === null, String(inode));
}

try { attrServer.close(); } catch { /* already closed */ }

console.log(failures === 0 ? 'ALL_HARNESS_TESTS_PASSED' : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);