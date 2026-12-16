/* ============================================================
   Row 78 (cross-platform audit): how a tokenized command line is
   spawned and how a process tree is stopped, per OS.

   Windows facts this module relies on (Node.js child_process and
   process docs, Microsoft cmd and taskkill docs):
   - Node child_process: ".bat and .cmd files are not executable on
     their own without a terminal"; they run by "spawning cmd.exe and
     passing the .bat or .cmd file as an argument". npm, npx, pnpm and
     yarn are .cmd shims on Windows, so `npm test` with shell:false
     fails with ENOENT (or EINVAL for an explicit .cmd path).
   - cmd /d disables AutoRun, /s strips the outer quotes of the /c
     string; & < > [ ] | { } ^ = ; ! ' + , ` ~ and white space are
     special to cmd, and %VAR% expands even inside quotes. So an
     argument reaches cmd only when it holds no character that cmd
     could interpret (SAFE_CMD_ARG), quoted; anything else is refused
     with a clear message instead of being escaped (no injection, the
     run_shell promise "no shell is involved" still holds for every
     argument).
   - process.kill: "Windows platforms will throw an error if the pid
     is used to kill a process group"; subprocess.kill() on Windows
     ends only that one process. taskkill /pid N /t /f "Ends the
     specified process and any child processes started by it",
     forcefully.
   - options.detached on Windows gives the child "its own console
     window"; on POSIX it makes the child a process group leader.

   Pure apart from the injected file check and the spawn of
   taskkill: importable from the unit test scripts without electron.
   ============================================================ */
import { spawn, spawnSync, type SpawnOptions } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'

export type OsPlatform = NodeJS.Platform

/** cmd.exe internal commands (no .exe exists for them): dir, type, echo...
    They run through cmd like a .cmd shim. */
export const CMD_BUILTINS = new Set([
  'assoc', 'call', 'cd', 'chdir', 'cls', 'copy', 'date', 'del', 'dir', 'echo', 'erase', 'ftype',
  'md', 'mkdir', 'mklink', 'move', 'path', 'popd', 'pushd', 'rd', 'ren', 'rename', 'rmdir',
  'set', 'start', 'time', 'title', 'type', 'ver', 'vol',
])

/** An argument cmd.exe cannot reinterpret once quoted: letters (any
    script), digits, space and the punctuation of paths, options and
    package names. Never: " % ! ^ & | < > ( ) or control characters. */
const SAFE_CMD_ARG = /^[\p{L}\p{N} _\-.,/\\:=@+~#[\]{}']*$/u

export interface SpawnPlan {
  file: string
  args: string[]
  /** true when file is cmd.exe and args[0] is the prebuilt /d /s /c line */
  viaCmd: boolean
  windowsVerbatimArguments?: boolean
}

export interface ResolveOptions {
  platform?: OsPlatform
  env?: NodeJS.ProcessEnv
  cwd?: string
  /** test seam: true when a regular file exists at p */
  isFile?: (p: string) => boolean
}

function defaultIsFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile()
  } catch {
    return false
  }
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  // Windows environment names are case-insensitive (Path, PATH, PathExt)
  const key = Object.keys(env).find((k) => k.toUpperCase() === name)
  return key === undefined ? undefined : env[key]
}

/** Windows: the full path argv0 resolves to through the cwd and PATH with
    PATHEXT, or null. An argv0 with an extension or a directory part is
    checked as given (plus PATHEXT when it has no extension). */
export function whichWindows(argv0: string, opts: ResolveOptions = {}): string | null {
  const w = path.win32
  const env = opts.env ?? process.env
  const isFile = opts.isFile ?? defaultIsFile
  const exts = (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim()).filter(Boolean)
  const hasExt = w.extname(argv0) !== ''
  const candidatesIn = (dir: string): string[] => {
    const base = w.resolve(dir, argv0)
    return hasExt ? [base, ...exts.map((e) => base + e)] : exts.map((e) => base + e)
  }
  const hasDir = /[\\/]/.test(argv0) || /^[A-Za-z]:/.test(argv0)
  const dirs: string[] = []
  if (hasDir) dirs.push(opts.cwd ?? process.cwd())
  else {
    if (opts.cwd) dirs.push(opts.cwd)
    for (const d of (envValue(env, 'PATH') ?? '').split(';')) {
      const t = d.trim().replace(/^"(.*)"$/, '$1')
      if (t) dirs.push(t)
    }
  }
  for (const d of dirs) {
    for (const c of candidatesIn(d)) if (isFile(c)) return c
  }
  return null
}

/** The process to spawn for a tokenized argv. POSIX: argv as is. Windows:
    a .cmd/.bat shim (npm, npx) or a cmd built-in (dir, type) runs through
    `cmd.exe /d /s /c` with every argument quoted, only when no argument
    holds a character cmd would interpret; otherwise it throws a message
    the model can act on. A .exe/.com runs directly (Node finds it). */
export function planSpawn(argv: readonly string[], opts: ResolveOptions = {}): SpawnPlan {
  const platform = opts.platform ?? process.platform
  if (argv.length === 0 || typeof argv[0] !== 'string' || argv[0] === '') throw new Error('the command is empty')
  const [cmd, ...rest] = argv as string[]
  if (platform !== 'win32') return { file: cmd, args: rest, viaCmd: false }
  const lower = cmd.toLowerCase()
  const builtin = CMD_BUILTINS.has(lower) && !/[\\/.]/.test(cmd)
  let target: string | null = null
  if (!builtin) {
    const found = whichWindows(cmd, opts)
    if (found === null) return { file: cmd, args: rest, viaCmd: false } // Node reports ENOENT
    const ext = path.win32.extname(found).toLowerCase()
    if (ext !== '.cmd' && ext !== '.bat') return { file: found, args: rest, viaCmd: false }
    target = found
  }
  // the resolved shim path itself may sit under "Program Files (x86)":
  // parentheses are literal inside its quotes; it never holds " % ! ^ & | < >
  if (target !== null && !SAFE_CMD_ARG.test(target.replace(/[()]/g, ''))) {
    throw new Error(`${cmd} resolves to a path cmd.exe cannot run safely: ${target.slice(0, 120)}`)
  }
  for (const a of rest) {
    if (!SAFE_CMD_ARG.test(a)) {
      throw new Error(
        `${cmd} runs through cmd.exe on Windows, and an argument holds a character cmd.exe would interpret (" % ! ^ & | < > ( )): ${a.slice(0, 80)}. ` +
          'Remove that character, or call the program it starts directly (for example node with the script path).'
      )
    }
  }
  const quote = (s: string): string => `"${s}"`
  const line = [builtin ? cmd : quote(target as string), ...rest.map(quote)].join(' ')
  const env = opts.env ?? process.env
  const comspec = envValue(env, 'COMSPEC') || 'cmd.exe'
  return { file: comspec, args: ['/d', '/s', '/c', `"${line}"`], viaCmd: true, windowsVerbatimArguments: true }
}

/** Spawn options merged with the plan (windowsVerbatimArguments for cmd). */
export function planOptions<T extends SpawnOptions>(plan: SpawnPlan, options: T): T {
  return plan.windowsVerbatimArguments ? { ...options, windowsVerbatimArguments: true } : options
}

/** POSIX: a long-running child leads its own process group so the whole
    tree can be signalled. Windows: no detach (it would open a console
    window); the tree is ended with taskkill /t instead. */
export function detachForTree(platform: OsPlatform = process.platform): boolean {
  return platform !== 'win32'
}

/** The taskkill argv that ends pid and its children, forcefully. */
export function taskkillArgs(pid: number): string[] {
  return ['/pid', String(pid), '/t', '/f']
}

/** Ends a process tree. POSIX: signals the process group -pid (the child
    was spawned detached); falls back to the pid alone when it leads no
    group. Windows: taskkill /pid N /t /f (signals do not exist there;
    always forceful). sync: wait for taskkill (the quit path). Returns
    false when nothing could be signalled (already gone). */
export function killTree(
  pid: number,
  signal: NodeJS.Signals = 'SIGTERM',
  opts: { platform?: OsPlatform; sync?: boolean; group?: boolean } = {}
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  const platform = opts.platform ?? process.platform
  if (platform === 'win32') {
    const system = process.env.SystemRoot || process.env.windir
    const exe = system ? path.win32.join(system, 'System32', 'taskkill.exe') : 'taskkill.exe'
    try {
      if (opts.sync) {
        const r = spawnSync(exe, taskkillArgs(pid), { stdio: 'ignore', windowsHide: true, timeout: 10_000 })
        return r.status === 0
      }
      const child = spawn(exe, taskkillArgs(pid), { stdio: 'ignore', windowsHide: true })
      child.on('error', () => undefined)
      return true
    } catch {
      return false
    }
  }
  try {
    process.kill(opts.group === false ? pid : -pid, signal)
    return true
  } catch {
    if (opts.group === false) return false
    try {
      process.kill(pid, signal)
      return true
    } catch {
      return false
    }
  }
}

/** Row 79 (O1): ends a spawned child; on Windows its whole tree. Node's
    subprocess.kill() on Windows ends that one process only (row 78), so an
    engine that starts its own workers (Ollama's runner, a Python server's
    children) left them running after Stop or quit. Windows: taskkill
    /pid N /t /f (always forceful, as child.kill() already was there);
    child.kill() when taskkill could not be started. POSIX: child.kill(signal)
    unchanged (the engines are not process group leaders). */
export function endChildTree(
  child: { pid?: number; kill(signal?: NodeJS.Signals | number): boolean },
  signal: NodeJS.Signals = 'SIGTERM',
  opts: { platform?: OsPlatform; killTreeFn?: (pid: number) => boolean } = {}
): void {
  const platform = opts.platform ?? process.platform
  if (platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    const ended = (opts.killTreeFn ?? ((pid: number) => killTree(pid, 'SIGTERM', { platform })))(child.pid)
    if (ended) return
  }
  try {
    child.kill(signal)
  } catch {
    /* already gone */
  }
}
