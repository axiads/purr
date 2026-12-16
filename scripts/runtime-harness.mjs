// Runtime-verification harness helpers (row 30), shared by
// scripts/verify-runtime.mjs and unit-tested by scripts/test-runtime-harness.mjs:
//
// - createPrivateHome / removePrivateHome: every verify-runtime run gets its
//   own HOME under the OS temp dir (mkdtemp) and removes it at the end, so no
//   run ever reads or writes the caller's real ~/.config/purr.
// - appEnv: the environment every spawned app instance gets: PURR_TEST_HIDDEN=1
//   (hidden window mode, src/main/index.ts), HOME and XDG_CONFIG_HOME inside
//   the private home, whatever HOME the caller had.
// - createProcessTracker: the processes the script spawned, tracked by PID.
//   Only these are ever stopped (by process group, spawn detached), never a
//   foreign process named purr (row 30 item 3; the old pgrep -x purr / kill
//   every purr behaviour is gone).
// - pickFreePort: a free TCP port chosen at start, so the script never
//   attaches to a fixed 9222 that a stand-in or another app may hold.
// - spawnFakeServer (row 39): spawns a fake server script that listens on an
//   ephemeral port and resolves its ACTUAL port from the machine-readable
//   stdout line "PURR_FAKE_READY <name> <port>" the fakes print.
// - processTreePids / processSocketInodes / findClientSocketInode /
//   attributeConnection (row 39, owner answer 1): the fail-closed attribution
//   of a connection to the dummy listeners of the default engine ports -
//   foreign only when positively found outside this run's process tree.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Creates the private HOME (and its .config) under the OS temp dir; returns its path. */
export function createPrivateHome(prefix = 'purr-verify-home-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(home, '.config'), { recursive: true });
  return home;
}

/** Removes the private HOME and everything under it (the run's user-data dir included). */
export function removePrivateHome(home) {
  if (!home) return;
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // a dying child may still hold a file; the temp dir is the OS's to clean
  }
}

/**
 * The environment for a spawned app instance: hidden test mode on, HOME and
 * XDG_CONFIG_HOME inside the private home. The caller's HOME is irrelevant.
 * ELECTRON_RUN_AS_NODE from the session would make the Electron binary run as
 * plain Node, so it is removed (same reason as the old verify-runtime code).
 */
export function appEnv(home, baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  env.HOME = home;
  env.XDG_CONFIG_HOME = join(home, '.config');
  env.PURR_TEST_HIDDEN = '1';
  return env;
}

/** True while a process with this PID exists (EPERM means it exists, owned by another user). */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * Tracks the processes this script spawned. spawnTracked starts them detached
 * (new process group, pgid = pid) so the whole group can be signalled with
 * kill(-pid). stopTracked(tag) signals only the tracked children of that tag
 * (default: all), waits for them to die and escalates to SIGKILL. A foreign
 * process that happens to be named purr is never touched: it was never
 * tracked, and nothing here enumerates process names.
 */
export function createProcessTracker() {
  /** @type {{ pid: number, tag: string, child: import('node:child_process').ChildProcess }[]} */
  const children = [];

  function track(child, tag) {
    children.push({ pid: child.pid, tag, child });
    return child;
  }

  /** True once node has reaped the child: its PID may then belong to anyone else. */
  const reaped = (c) => !c.child || c.child.exitCode !== null || c.child.signalCode !== null;

  /** True while any member of the child's process group (pgid = its pid) exists. */
  function groupAlive(pid) {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (e) {
      return e.code === 'EPERM';
    }
  }

  /** A tracked child still counts while it is not reaped or its group has members left. */
  const entryAlive = (c) => !reaped(c) || groupAlive(c.pid);

  function spawnTracked(cmd, args, { tag = 'app', env, cwd } = {}) {
    const child = spawn(cmd, args, { env, cwd, detached: true, stdio: 'ignore' });
    return track(child, tag);
  }

  /** The PIDs tracked for a tag (all tags when omitted). */
  function pids(tag) {
    prune();
    return children.filter((c) => !tag || c.tag === tag).map((c) => c.pid);
  }

  /**
   * Signals a tracked child's process group. The single-PID fallback is used
   * only while node has not reaped the child: after that its PID may already
   * belong to a foreign process (the owner's purr included), which must never
   * be signalled. The group signal stays safe after the leader is reaped:
   * Linux does not hand out a PID that is still in use as a process group id.
   */
  function killEntry(c, signal = 'SIGTERM') {
    try {
      process.kill(-c.pid, signal);
    } catch {
      if (reaped(c)) return;
      try {
        process.kill(c.pid, signal);
      } catch {
        /* already dead */
      }
    }
  }

  /** Signals a tracked PID's group; a PID that is not tracked is never signalled. */
  function killGroup(pid, signal = 'SIGTERM') {
    for (const c of children) if (c.pid === pid) killEntry(c, signal);
  }

  /** Forgets the children that are gone (reaped, group empty), so a later stop never signals a reused PID. */
  function prune() {
    for (let i = children.length - 1; i >= 0; i--) if (!entryAlive(children[i])) children.splice(i, 1);
  }

  /** Stops only the tracked children of a tag; resolves true when they and their groups are all gone. */
  async function stopTracked(tag, { timeoutMs = 20000 } = {}) {
    prune();
    const toStop = children.filter((c) => !tag || c.tag === tag);
    for (const c of toStop) killEntry(c, 'SIGTERM');
    let deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!toStop.some(entryAlive)) break;
      await sleep(200);
    }
    for (const c of toStop) if (entryAlive(c)) killEntry(c, 'SIGKILL');
    deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!toStop.some(entryAlive)) break;
      await sleep(100);
    }
    const done = !toStop.some(entryAlive);
    prune();
    return done;
  }

  /** Synchronous last-resort kill of every tracked group (the exit handler). */
  function stopAllSync() {
    for (const c of children) killEntry(c, 'SIGTERM');
  }

  return { track, spawnTracked, pids, killGroup, stopTracked, stopAllSync };
}

/**
 * Picks a free TCP port on 127.0.0.1 (bind port 0, read the OS choice, close).
 * The old fixed 9222 default is gone: the script never attaches to a port
 * chosen by anyone else (row 30 check (d)).
 */
export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Row 39: spawns a fake server script and resolves { child, port } with its
 * ACTUAL port. Every fake listens on port 0 (ephemeral) and reports the port
 * on stdout as "PURR_FAKE_READY <name> <port>"; this waits for that line (or
 * rejects when the script dies first or stays silent). The child is tracked
 * like every other process of the run, so stopTracked still stops it.
 */
export function spawnFakeServer(tracker, cmd, args, { tag = 'fake', env, cwd, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    tracker.track(child, tag);
    let settled = false;
    let buffer = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
      reject(new Error(`fake server did not report its port within ${timeoutMs}ms`));
    }, timeoutMs);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return; // the pipe keeps being drained, the buffer stops growing
      buffer += chunk;
      const m = /PURR_FAKE_READY\s+(\S+)\s+(\d+)/.exec(buffer);
      if (m) finish(resolve, { child, name: m[1], port: Number(m[2]) });
    });
    child.on('error', (e) => finish(reject, e));
    child.on('exit', (code) => {
      finish(reject, new Error(`fake server exited before reporting its port (code ${code})`));
    });
  });
}

/**
 * Row 39 (owner answer 1, 2026-12-15): the process tree of a run = the
 * tracked PIDs plus ALL their descendants (walk PPid in /proc/<pid>/stat).
 * The Electron network service and renderers are children and grandchildren
 * of the spawned app, so tracker.pids() alone would miss their connections;
 * a connection they make must count as the run's, never as foreign.
 */
export function processTreePids(rootPids, procRoot = '/proc') {
  const parentOf = new Map();
  let dirs = [];
  try { dirs = readdirSync(procRoot); } catch { return new Set(rootPids); }
  for (const d of dirs) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(join(procRoot, d, 'stat'), 'utf8');
      // comm may contain spaces and parentheses: the fields start after the
      // last ')'; fields[1] is the ppid (field 4 of stat)
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(fields[1]);
      if (Number.isFinite(ppid)) parentOf.set(Number(d), ppid);
    } catch { /* gone or unreadable */ }
  }
  const tree = new Set(rootPids.map(Number));
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, parent] of parentOf) {
      if (!tree.has(pid) && tree.has(parent)) { tree.add(pid); grew = true; }
    }
  }
  return tree;
}

/**
 * Row 39 review: the roots of this run's process tree for the attribution -
 * the harness process itself plus every tracked child. The harness is part
 * of the run: a connection it makes to a default port (a leftover fixed URL
 * in a check) must count as the run's, never as foreign. Its descendants
 * (the tracked fakes and app instances, and any untracked helper it spawns)
 * then join through the PPid walk.
 */
export function runTreeRoots(tracker, selfPid = process.pid) {
  return [selfPid, ...tracker.pids()];
}

/**
 * The socket inodes one process holds open. Returns { inodes, error }:
 * error is 'ENOENT' when the process is gone, 'EPERM' when it exists but
 * its fd table cannot be read (another user's process), null on success.
 */
export function processSocketInodes(pid, procRoot = '/proc') {
  const inodes = new Set();
  let fds;
  try { fds = readdirSync(join(procRoot, String(pid), 'fd')); }
  catch (e) { return { inodes: null, error: e?.code ?? 'UNKNOWN' }; }
  for (const fd of fds) {
    let link;
    try { link = readlinkSync(join(procRoot, String(pid), 'fd', fd)); } catch { continue; }
    const m = /^socket:\[(\d+)\]$/.exec(link);
    if (m) inodes.add(m[1]);
  }
  return { inodes, error: null };
}

/**
 * Row 39 (owner answer 1): the client socket inode of one connection to a
 * local port, from /proc/net/tcp{,6}: the entry whose LOCAL port is the
 * client's ephemeral port and whose REMOTE port is the server's. Any TCP
 * state of the client entry counts (the owner: accept any state); inode 0
 * (an entry without a socket, e.g. TIME_WAIT) does not. null when no such
 * entry exists - the caller fails closed.
 */
export function findClientSocketInode(clientPort, serverPort, procRoot = '/proc') {
  const hex = (n) => Number(n).toString(16).toUpperCase().padStart(4, '0');
  const wantLocal = hex(clientPort);
  const wantRemote = hex(serverPort);
  for (const file of [join(procRoot, 'net/tcp'), join(procRoot, 'net/tcp6')]) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      if (cols[1].split(':')[1] !== wantLocal) continue; // local port = the client's
      if (cols[2].split(':')[1] !== wantRemote) continue; // remote port = the server's
      if (cols[9] === '0') continue; // no socket behind this entry
      return cols[9];
    }
  }
  return null;
}

/**
 * Row 39 (owner answer 1, fail-closed): attributes one TCP connection.
 * FOREIGN only when the client socket inode is positively found in the fd
 * table of a process OUTSIDE this run's process tree; everything not
 * positively attributed - a client socket already closed, an unreadable
 * /proc, a race - counts as this run's and fails the check, so a regression
 * in this run's app can never pass silently. Reading /proc/<pid>/fd of a
 * foreign process is read-only and allowed; nothing here ever signals,
 * stops or writes to it (row 30: a purr running elsewhere is never touched).
 * Returns { verdict: 'suite', pid } or { verdict: 'foreign', pid }; pid is
 * null when no process could be named.
 */
export function attributeConnection(clientInode, rootPids, procRoot = '/proc') {
  const tree = processTreePids(rootPids, procRoot);
  let unreadableTreePid = null;
  for (const pid of tree) {
    const { inodes, error } = processSocketInodes(pid, procRoot);
    if (inodes) {
      if (inodes.has(String(clientInode))) return { verdict: 'suite', pid };
    } else if (error === 'EPERM') {
      unreadableTreePid = pid; // exists but unreadable: the run cannot be ruled out
    }
  }
  // not in our tree: foreign only when positively found outside it
  let dirs = [];
  try { dirs = readdirSync(procRoot); } catch { return { verdict: 'suite', pid: unreadableTreePid }; }
  for (const d of dirs) {
    if (!/^\d+$/.test(d)) continue;
    const pid = Number(d);
    if (tree.has(pid)) continue;
    const { inodes } = processSocketInodes(pid, procRoot);
    if (inodes && inodes.has(String(clientInode))) return { verdict: 'foreign', pid };
  }
  // unattributable: fail closed, it counts as this run's
  return { verdict: 'suite', pid: unreadableTreePid };
}