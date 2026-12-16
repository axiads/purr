/* ============================================================
    Row 48 part 6: the background process registry.

    start_process spawns a command that KEEPS RUNNING after the
    reply (a dev server, a file watcher); the model gets the id
    at once and steers the process with process_output and
    stop_process. The permission gate is run_shell's (the loop
    confirms start_process like run_shell; the tokenizer and the
    .purr argv gate of guards.ts run here too).

    Every child is spawned detached, so it leads its own process
    group: stopping kills the whole group (no orphaned node or
    esbuild children), and the registry stops everything it holds
    when the session is deleted and when purr quits.

    Pure Node: only builtins, importable from the unit test
    scripts without electron.
    ============================================================ */
import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { resolve, sep } from 'node:path'
import type { ProcessInfoView } from '../../../../shared/contracts/agent'
import { detachForTree, killTree, planOptions, planSpawn } from '../../../lib/osCommand'
import { argvProtectedHit, assertShellArgv, isProtectedPath, noSymlinkBelow, protectedBelowRoot, tokenizeCommand, type ShellPurrException } from '../../safety/index'

/** Hard cap of processes one session may hold (row 48 part 6). */
export const MAX_PROCESSES_PER_SESSION = 5
/** Log ring buffer: at most this many lines per process. */
export const LOG_MAX_LINES = 200
/** Log ring buffer: at most this many chars per process. */
export const LOG_MAX_CHARS = 40_000
/** ms between the SIGTERM of a stop and the SIGKILL fallback. */
export const STOP_KILL_DELAY_MS = 2_000

export interface ProcessEntry {
  id: string
  sessionId: string
  /** the command line as the model wrote it (what the strip shows) */
  command: string
  argv: string[]
  /** the absolute folder the process runs in (inside the work folder) */
  cwd: string
  pid: number
  startedAt: number
  /** true once the process exited (or failed to spawn) */
  exited: boolean
  exitCode: number | null
  /** the first loopback URL the output showed (http://localhost:PORT or
      http://127.0.0.1:PORT ...), null when the output had none: the strip
      offers Open in browser / Preview only with it (row 48 part 6) */
  url: string | null
  child: ChildProcess
  /** log lines, oldest first, capped by LOG_MAX_LINES / LOG_MAX_CHARS */
  lines: string[]
  /** total chars kept (the cap check) */
  logChars: number
}

/** The loopback URL pattern of row 48 part 6: http(s) on localhost,
    127.0.0.1 or [::1], with or without a port. Dev servers print it
    ("Local: http://localhost:5173/"); the strip turns it into the
    Open-in-browser and Preview actions. Loopback ONLY: a URL to any other
    host is never offered (the row names localhost / 127.0.0.1). */
const LOOPBACK_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?[^\s"'<>)]*/gi

/** Finds the first loopback URL in text (pure, for the tests). */
export function findLoopbackUrl(text: string): string | null {
  const m = LOOPBACK_URL_RE.exec(text)
  LOOPBACK_URL_RE.lastIndex = 0
  return m ? m[0] : null
}

/** Row 48 part 6: true when the URL is an http(s) URL on a loopback host
    (localhost, 127.0.0.1 or [::1]), with or without a port. 'Open in
    browser' and the Preview pane accept loopback URLs ONLY - a URL to any
    other host is refused (the row names localhost / 127.0.0.1). Pure. */
export function isLoopbackUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  const host = u.hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

/** The serializable view of a registry entry (the IPC never carries the
    ChildProcess). */
export function toProcessView(entry: ProcessEntry): ProcessInfoView {
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    command: entry.command,
    cwd: entry.cwd,
    pid: entry.pid,
    startedAt: entry.startedAt,
    exited: entry.exited,
    exitCode: entry.exitCode,
    url: entry.url,
  }
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep)
}

export interface StartProcessOptions {
  sessionId: string
  /** the command line as the model wrote it */
  command: string
  /** the session's work folder (the default cwd; required) */
  workFolder: string
  /** optional subfolder of the work folder to run in */
  cwdRel?: string
  /** the run_shell .purr exception context (skill script paths) */
  shellExc?: ShellPurrException
  /** row 62 part 2: the protected folders of the run (only the Computer-
      access home root carries them); a cwd inside one is refused even in
      Bypass. Absent or empty: no protected folders. */
  protectedPaths?: string[]
  /** row 62 review: folders an argument may name although protected (the
      run's enabled skill folders) */
  protectedAllow?: string[]
}

export class ProcessRegistry {
  private bySession = new Map<string, ProcessEntry[]>()
  private byId = new Map<string, ProcessEntry>()
  private nextId = 1

  /** Spawns the command detached (its own process group) and returns the
      entry at once; the log fills in from the pipes. Throws on an empty or
      unterminated command, on a `.purr` argv entry, on a cwd outside the
      work folder, and when the session already holds 5 processes. */
  start(opts: StartProcessOptions): ProcessEntry {
    const argv = tokenizeCommand(opts.command)
    assertShellArgv(argv, opts.shellExc)
    if (!opts.workFolder) throw new Error('start_process needs a work folder, and none is set')
    const root = resolve(opts.workFolder)
    const cwd = opts.cwdRel && opts.cwdRel.trim()
      ? resolve(root, opts.cwdRel.trim())
      : root
    if (!isInside(root, cwd)) {
      throw new Error(`start_process refused: cwd is outside the work folder: ${opts.cwdRel}`)
    }
    // row 62 part 2: a cwd inside a protected folder of the home root is
    // refused (the root itself is never protected; the file tools refuse
    // the same paths)
    const protectedPaths = protectedBelowRoot(root, opts.protectedPaths ?? [])
    if (protectedPaths.length > 0 && isProtectedPath(cwd, protectedPaths)) {
      throw new Error(`start_process refused: cwd is a protected folder: ${opts.cwdRel}`)
    }
    const hit = argvProtectedHit(argv, cwd, opts.protectedPaths ?? [], homedir(), opts.protectedAllow ?? [])
    if (hit !== null) throw new Error(`start_process refused: an argument names a protected folder: ${hit.slice(0, 120)}`)
    // row 55 (audit zone 1, F1 sibling): the cwd check is lexical; a cwd
    // through a symlinked folder would start the process outside the work
    // folder (the row-40 rule of the file tools)
    if (cwd !== root && !noSymlinkBelow(root, cwd, { subtree: false })) {
      throw new Error(`start_process refused: cwd crosses a symlink: ${opts.cwdRel}`)
    }
    // review row 48 (F2): the cap counts the RUNNING processes; a stopped or
    // exited entry stays listed in the strip but no longer holds a slot
    const existing = (this.bySession.get(opts.sessionId) ?? []).filter((e) => !e.exited)
    if (existing.length >= MAX_PROCESSES_PER_SESSION) {
      throw new Error(`start_process refused: the session already holds ${MAX_PROCESSES_PER_SESSION} processes; stop one first (stop_process)`)
    }
    const entry: ProcessEntry = {
      id: `proc-${this.nextId++}`,
      sessionId: opts.sessionId,
      command: opts.command,
      argv,
      cwd,
      pid: -1, // filled from the spawn; the tests read it after start
      startedAt: Date.now(),
      exited: false,
      exitCode: null,
      url: null,
      child: null as unknown as ChildProcess,
      lines: [],
      logChars: 0,
    }
    // row 78: Windows runs a .cmd shim (npm run dev) through cmd.exe with
    // quoted, cmd-inert arguments only (lib/osCommand.ts)
    const plan = planSpawn(argv, { cwd })
    const child = spawn(plan.file, plan.args, planOptions(plan, {
      cwd,
      // detached (POSIX): the child leads its own process group, so stop
      // kills the whole tree (the row's "no orphans"); unref keeps purr
      // from waiting on it at quit (stopAll runs there anyway). Row 78:
      // Windows does not detach (that opens a console window); stop ends
      // the tree with taskkill /t instead
      detached: detachForTree(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }))
    entry.child = child
    entry.pid = child.pid ?? -1
    const absorb = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (!entry.url) {
        const url = findLoopbackUrl(text)
        if (url) entry.url = url
      }
      for (const line of text.split('\n')) {
        const l = line.replace(/\r$/, '')
        if (l.length === 0) continue
        entry.lines.push(l)
        entry.logChars += l.length + 1
      }
      // cap the ring: drop oldest lines first, then cut the rest
      while (entry.lines.length > LOG_MAX_LINES || entry.logChars > LOG_MAX_CHARS) {
        const dropped = entry.lines.shift()
        if (dropped !== undefined) entry.logChars -= dropped.length + 1
      }
    }
    child.stdout?.on('data', (c: Buffer) => absorb(c))
    child.stderr?.on('data', (c: Buffer) => absorb(c))
    child.on('exit', (code) => {
      entry.exited = true
      entry.exitCode = typeof code === 'number' ? code : null
      entry.lines.push(`[process exited, code ${entry.exitCode ?? 'signal'}]`)
      entry.logChars += 40
    })
    child.on('error', (err) => {
      entry.exited = true
      entry.exitCode = null
      entry.lines.push(`[process error: ${err.message}]`)
      entry.logChars += 60
    })
    child.unref()
    const list = this.bySession.get(opts.sessionId) ?? []
    list.push(entry)
    this.bySession.set(opts.sessionId, list)
    this.byId.set(entry.id, entry)
    return entry
  }

  get(id: string): ProcessEntry | undefined {
    return this.byId.get(id)
  }

  list(sessionId: string): ProcessEntry[] {
    return (this.bySession.get(sessionId) ?? []).slice()
  }

  /** The last `tail` log lines (default 40), oldest first. Throws when the
      id is unknown: the tool turns that into the error observation. */
  tail(id: string, tail = 40): ProcessEntry {
    const entry = this.byId.get(id)
    if (!entry) throw new Error(`process_output refused: unknown process id ${id}`)
    void tail // the caller slices; the entry keeps the whole ring
    return entry
  }

  /** Stops the process's whole group (SIGTERM, SIGKILL after
      STOP_KILL_DELAY_MS). True when the id was known. */
  stop(id: string): boolean {
    const entry = this.byId.get(id)
    if (!entry) return false
    this.killGroup(entry)
    return true
  }

  /** Stops every process of one session (session deleted). */
  stopSession(sessionId: string): void {
    const list = this.bySession.get(sessionId) ?? []
    for (const entry of list) this.killGroup(entry)
    this.bySession.delete(sessionId)
    for (const entry of list) this.byId.delete(entry.id)
  }

  /** Stops every process of every session (purr quits). */
  stopAll(): void {
    for (const list of this.bySession.values()) {
      for (const entry of list) this.killGroup(entry)
    }
    this.bySession.clear()
    this.byId.clear()
  }

  private killGroup(entry: ProcessEntry): void {
    if (entry.exited || entry.pid <= 0) return
    // the negative pid is the whole process group (detached spawn); row 78:
    // on Windows process.kill(-pid) throws, so the old code marked a running
    // process as exited and left it running; killTree uses taskkill /t /f
    if (!killTree(entry.pid, 'SIGTERM')) {
      // the group is already gone
      entry.exited = true
      return
    }
    const child = entry.child
    const finish = (): void => {
      if (entry.exited) return
      if (!killTree(entry.pid, 'SIGKILL')) entry.exited = true
    }
    const timer = setTimeout(finish, STOP_KILL_DELAY_MS)
    terminating.add(entry)
    child.once('exit', () => {
      clearTimeout(timer)
      terminating.delete(entry)
    })
  }
}

/* review row 48 (S3): stopAll runs at before-quit, and purr is gone before
   the 2 s SIGKILL timer fires - a group that ignores or delays SIGTERM would
   outlive it. Every group still terminating when the main process exits gets
   its SIGKILL synchronously then (no orphans, the row's quit clause). */
const terminating = new Set<ProcessEntry>()
process.once('exit', () => {
  for (const entry of terminating) {
    if (entry.exited || entry.pid <= 0) continue
    // already gone: killTree returns false; Windows waits for taskkill here
    killTree(entry.pid, 'SIGKILL', { sync: true })
  }
})

/** The registry the loop, the tools and the IPC handlers share. */
export const processRegistry = new ProcessRegistry()