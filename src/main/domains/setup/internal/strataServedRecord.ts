/* ============================================================
   Row 87 item 1: the record purr keeps of a Strata IT started,
   so a LATER purr session (the 'Keep running after purr quits'
   choice) can Stop it. Written on both start paths of
   manager.ts (the `strata serve` runner path and the
   `strata launch` path) into <enginesDir>/strata/served.json,
   removed on a successful stop. stopStrata reads it when this
   session has neither a runner entry nor the in-session flag,
   and acts only when the record is still that process.

   Pure module: node builtins only (no electron), so
   scripts/test-owner-batch-2.mjs imports it directly. Every
   process check is injectable (manager.ts passes them through
   SetupManagerDeps), so tests need no real Strata.
   ============================================================ */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** What purr recorded when it started a Strata. `config` is the run
    config path of the `serve` kind (null for `launch`, which has no
    config of purr's); `binary` the one purr started it with. */
export interface StrataServedRecord {
  kind: 'serve' | 'launch'
  pid: number
  port: number
  config: string | null
  binary: string | null
  startedAt: string
}

export function servedRecordPath(enginesDir: string): string {
  return join(enginesDir, 'strata', 'served.json')
}

/** The record's file, or null: missing, unreadable, or not the shape purr
    writes (a foreign file is never acted on; the caller deletes it). */
export function readServedRecord(enginesDir: string): StrataServedRecord | null {
  const p = servedRecordPath(enginesDir)
  if (!existsSync(p)) return null
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>
    const kind = raw['kind'] === 'serve' || raw['kind'] === 'launch' ? raw['kind'] : null
    const pid = typeof raw['pid'] === 'number' && Number.isInteger(raw['pid']) && raw['pid'] > 0 ? raw['pid'] : null
    const port = typeof raw['port'] === 'number' && Number.isInteger(raw['port']) && raw['port'] > 0 && raw['port'] <= 65535 ? raw['port'] : null
    if (kind === null || pid === null || port === null) return null
    const config = typeof raw['config'] === 'string' && raw['config'] !== '' ? raw['config'] : null
    const binary = typeof raw['binary'] === 'string' && raw['binary'] !== '' ? raw['binary'] : null
    const startedAt = typeof raw['startedAt'] === 'string' ? raw['startedAt'] : ''
    return { kind, pid, port, config, binary, startedAt }
  } catch {
    return null
  }
}

export function writeServedRecord(enginesDir: string, rec: StrataServedRecord): void {
  try {
    mkdirSync(join(enginesDir, 'strata'), { recursive: true })
    writeFileSync(servedRecordPath(enginesDir), `${JSON.stringify(rec, null, 2)}\n`, 'utf8')
  } catch {
    // the record is a convenience, never a start blocker: a failed write
    // only means a later session cannot cross-stop this server
  }
}

export function clearServedRecord(enginesDir: string): void {
  try {
    rmSync(servedRecordPath(enginesDir), { force: true })
  } catch {
    // nothing to do: the record is gone as far as purr is concerned
  }
}

export function strataBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}`
}

/** The command line of a pid, for the identity check: /proc/<pid>/cmdline
    on Linux (NUL-separated), `ps -o args= -p <pid>` on macOS, null on
    Windows (the row: no cmdline check there, the port must answer). */
export function defaultStrataCmdline(pid: number): string | null {
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'latin1')
      const parts = raw.split('\0').filter((s) => s !== '')
      return parts.length ? parts.join(' ') : null
    } catch {
      return null
    }
  }
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 })
      const line = out.trim()
      return line === '' ? null : line
    } catch {
      return null
    }
  }
  return null
}

/** The process checks stopStrata and detectWithRunner run against a record.
    Every one is injectable (SetupManagerDeps), so tests need no real Strata. */
export interface StrataIdentityDeps {
  /** 'win32' skips the cmdline check (the row's Windows rule) */
  platform: string
  pidAlive: (pid: number) => boolean
  cmdline: (pid: number) => string | null
  /** the port answers GET /health with "service": "strata" */
  healthIsStrata: (baseUrl: string) => Promise<boolean>
}

/** Is the record still a process purr started?
    - kind 'serve': the recorded pid IS the server (purr's runner owns it):
      pid alive AND (off Windows: its cmdline contains 'serve' and, when the
      record names one, the config path) AND the port answers as Strata.
    - kind 'launch': the recorded pid is purr's `strata launch` CLI child,
      which EXITS by design once the server is ready (the server is detached,
      strata's docs name no pid for it - QUESTIONS.md of this run). The pid
      and cmdline checks cannot apply; the proof is the record's existence
      (written by purr, so a foreign record is never acted on) plus the port
      answering as Strata - the same proof the row uses for Windows.
    A dead pid, a recycled one with a foreign cmdline, or a port that no
    longer answers as Strata makes the record stale: the stop path deletes
    it, and detection deletes it when no Strata answers the recorded port
    any more (owner 2026-12-17, the launch-pid answer of this run). */
export async function servedRecordIsOurs(rec: StrataServedRecord, deps: StrataIdentityDeps): Promise<boolean> {
  const url = strataBaseUrl(rec.port)
  if (rec.kind === 'launch') {
    return deps.healthIsStrata(url)
  }
  if (!deps.pidAlive(rec.pid)) return false
  if (deps.platform !== 'win32') {
    const cmd = deps.cmdline(rec.pid)
    if (cmd === null) return false
    if (!cmd.includes('serve')) return false
    if (rec.config !== null && !cmd.includes(rec.config)) return false
  }
  return deps.healthIsStrata(url)
}

/** Stops a record of kind 'serve': SIGTERM to the process (group: false -
    the runner's child, not a group leader of purr's), wait up to waitMs for
    the port to close, then SIGKILL. Returns false only when the port is
    still open after the SIGKILL (the caller keeps the record then, so a
    later Stop can try again - the row 85 F24 rule). */
export async function stopServedStrataServe(
  rec: StrataServedRecord,
  deps: {
    killTree: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => boolean
    portOpen: (baseUrl: string) => Promise<boolean>
    waitMs: number
    pollMs?: number
  },
): Promise<boolean> {
  const url = strataBaseUrl(rec.port)
  deps.killTree(rec.pid, 'SIGTERM')
  const poll = deps.pollMs ?? 250
  const deadline = Date.now() + deps.waitMs
  const isOpen = async (): Promise<boolean> => {
    try {
      return await deps.portOpen(url)
    } catch {
      return false
    }
  }
  let open = await isOpen()
  while (open && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, poll))
    open = await isOpen()
  }
  if (open) deps.killTree(rec.pid, 'SIGKILL')
  // after the SIGKILL the port may need a moment more; one last look keeps
  // the answer honest without a second wait window
  await new Promise((r) => setTimeout(r, Math.min(poll, 250)))
  return !(await isOpen())
}