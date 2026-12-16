/* ============================================================
   Row 26 (§4.2): the stdio transport of one MCP server.
   spawn(command, args, { shell: false, env: {...process.env,
   ...cfg.env} }); newline framing with a line buffer; stdout
   lines that are not JSON-RPC are dropped and logged; stderr
   kept as a capped log (last 200 lines) shown in settings;
   shutdown per the spec (close stdin, 2 s, SIGTERM, 2 s,
   SIGKILL; Windows: kill). Pure module: no electron imports.
   ============================================================ */
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { killTree, planOptions, planSpawn } from '../../../../lib/osCommand'
import { LineFramer } from './framing'
import {
  DROPPED_LINE_MAX_CHARS,
  SHUTDOWN_STDIN_CLOSE_MS,
  SHUTDOWN_TERM_MS,
  STDERR_LINE_MAX_CHARS,
  STDERR_LOG_MAX_LINES,
  isJsonRpcMessage,
  type JsonRpcMessage,
} from './types'

export interface ShutdownTimings {
  stdinCloseMs: number
  termMs: number
}

export const DEFAULT_SHUTDOWN_TIMINGS: ShutdownTimings = {
  stdinCloseMs: SHUTDOWN_STDIN_CLOSE_MS,
  termMs: SHUTDOWN_TERM_MS,
}

export interface StdioServer {
  /** writes one JSON-RPC line: an already-serialized line or an object
      (newline appended by the transport in both cases) */
  write(msg: string | JsonRpcMessage | Record<string, unknown>): void
  /** delivers every parsed JSON-RPC message from stdout; non-JSON-RPC lines
      never reach here (dropped and logged) */
  onMessage(cb: (msg: JsonRpcMessage) => void): void
  /** the capped log: '[stderr] ...' lines plus dropped '[stdout] ...' lines */
  logLines(): string[]
  hasExited(): boolean
  /** the server process id (null never; the spawn either has one or errored) */
  pid(): number | null
  onExit(cb: () => void): void
  /** the spec shutdown: close stdin, wait, SIGTERM, wait, SIGKILL */
  shutdown(timings?: ShutdownTimings): Promise<void>
  /** quit-time best effort: close stdin and SIGTERM at once, no waiting */
  killNow(): void
}

export function spawnServer(command: string, args: string[], env: Record<string, string>): StdioServer {
  // §4.2 / §5: commands are spawned WITHOUT a shell; env is the inherited
  // environment with the config's env merged over it
  // row 78: on Windows `npx -y some-server` (npx is a .cmd shim) runs
  // through cmd.exe with quoted, cmd-inert arguments (lib/osCommand.ts);
  // POSIX spawns the command as is
  const fullEnv = { ...process.env, ...env } as NodeJS.ProcessEnv
  const plan = planSpawn([command, ...args], { env: fullEnv })
  const child = spawn(plan.file, plan.args, planOptions(plan, {
    shell: false,
    env: fullEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }))

  const log: string[] = []
  const pushLog = (line: string): void => {
    log.push(line)
    while (log.length > STDERR_LOG_MAX_LINES) log.shift()
  }

  let exited = false
  const exitWaiters: Array<() => void> = []
  const markExited = (note: string): void => {
    if (exited) return
    exited = true
    pushLog(`[stdio] ${note}`)
    for (const wake of exitWaiters.splice(0)) wake()
  }

  // stdout: framing, JSON-RPC validation, drop rule (§4.2)
  const stdoutFramer = new LineFramer()
  const stdoutDecoder = new StringDecoder('utf8')
  let messageCb: ((msg: JsonRpcMessage) => void) | null = null
  // stdout stays in Buffer mode; StringDecoder splits the utf8 sequences
  child.stdout?.on('data', (raw: unknown) => {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
    for (const line of stdoutFramer.feed(stdoutDecoder.write(chunk))) {
      if (line.trim() === '') continue // blank lines are not logged noise
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        parsed = null
      }
      if (isJsonRpcMessage(parsed)) {
        messageCb?.(parsed)
      } else {
        // dropped and logged, cut so one long garbage line cannot flood
        pushLog(`[stdout] not JSON-RPC: ${line.slice(0, DROPPED_LINE_MAX_CHARS)}`)
      }
    }
  })
  stdoutFramer.setOnOverflow(() => pushLog('[stdout] line over the size cap dropped'))
  // a final flush of the decoder so the last partial utf8 sequence is not lost
  child.stdout?.on('end', () => {
    const rest = stdoutDecoder.end()
    if (rest) for (const line of stdoutFramer.feed(rest)) if (line.trim() !== '') pushLog(`[stdout] not JSON-RPC: ${line.slice(0, DROPPED_LINE_MAX_CHARS)}`)
  })

  // stderr: the capped log shown in settings (§4.2)
  const stderrFramer = new LineFramer()
  const stderrDecoder = new StringDecoder('utf8')
  child.stderr?.on('data', (raw: unknown) => {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
    for (const line of stderrFramer.feed(stderrDecoder.write(chunk))) {
      pushLog(`[stderr] ${line.slice(0, STDERR_LINE_MAX_CHARS)}`)
    }
  })
  child.stderr?.on('end', () => {
    const rest = stderrDecoder.end()
    if (rest) pushLog(`[stderr] ${rest.slice(0, STDERR_LINE_MAX_CHARS)}`)
  })

  child.on('error', (err: Error) => {
    markExited(`spawn error: ${err.message}`)
  })
  child.on('exit', (code: number | null, signal: string | null) => {
    markExited(signal ? `exited on signal ${signal}` : `exited with code ${code ?? 'null'}`)
  })

  const waitExit = (ms: number): Promise<boolean> => {
    if (exited) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(false)
      }, ms)
      timer.unref?.()
      exitWaiters.push(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  const write = (msg: string | JsonRpcMessage | Record<string, unknown>): void => {
    if (exited || !child.stdin || child.stdin.destroyed) return
    try {
      child.stdin.write(typeof msg === 'string' ? `${msg}\n` : `${JSON.stringify(msg)}\n`)
    } catch {
      // a dead stdin must never throw into the negotiation
    }
  }

  const shutdown = async (timings: ShutdownTimings = DEFAULT_SHUTDOWN_TIMINGS): Promise<void> => {
    if (exited) return
    // 1. close stdin; a well-behaved server exits on the EOF (§4.2, X12)
    try { child.stdin?.end() } catch { /* already gone */ }
    if (await waitExit(timings.stdinCloseMs)) return
    if (process.platform === 'win32') {
      // Windows has no POSIX signals: kill is the escalation (§4.2); row 78:
      // the whole tree (npx -> cmd -> node), not only the direct child
      if (!child.pid || !killTree(child.pid)) {
        try { child.kill() } catch { /* already gone */ }
      }
      await waitExit(1000)
      return
    }
    // 2. SIGTERM, then SIGKILL after the second wait
    try { child.kill('SIGTERM') } catch { /* already gone */ }
    if (await waitExit(timings.termMs)) return
    try { child.kill('SIGKILL') } catch { /* already gone */ }
    await waitExit(1000)
  }

  const killNow = (): void => {
    if (exited) return
    try { child.stdin?.end() } catch { /* already gone */ }
    // row 78: on Windows end the tree (taskkill /t, waited for: purr quits)
    if (process.platform === 'win32' && child.pid && killTree(child.pid, 'SIGTERM', { sync: true })) return
    try { child.kill('SIGTERM') } catch { /* already gone */ }
  }

  return {
    write,
    onMessage: (cb) => { messageCb = cb },
    logLines: () => [...log],
    hasExited: () => exited,
    pid: () => child.pid ?? null,
    onExit: (cb) => {
      if (exited) { cb(); return }
      exitWaiters.push(cb)
    },
    shutdown,
    killNow,
  }
}