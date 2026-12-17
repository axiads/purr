/**
 * Row 19 (setup design §5 + §6): runner-ul motoarelor pornite de purr.
 * Fiecare motor pornit e un proces copil al main-ului, legat de 127.0.0.1,
 * cu output-ul streaming ca logLines (max 500 de caractere/linie, §5), cu cel
 * mult O REPORNIRE automata la un crash (§6: "at most one automatic restart,
 * then a toast") si omorat la quit (decizia 1.5; managerul/aplicația decide).
 *
 * Porturile libere (§1.6): pornim de la 8090 si sarim peste porturile ocupate.
 * Gata-insemnat (readiness): polling pe URL-ul de health; 503 = inca se
 * incarca (llama-server /health, tools/server/README.md), 200 = ready.
 *
 * Cheile API (§1.7 / decizia 7): llama.cpp primeste un key aleator, generat
 * aici cu node:crypto.
 *
 * Nimic nu importa electron: binarul, argumentele si portul vin de la
 * caller (manager.ts), ca testele sa poata porni scripturi fake pe porturi
 * libere fara sa atinga 11434 / 8080.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readSync } from 'node:fs'
import { dirname } from 'node:path'
import type { EngineId } from '../../../../shared/contracts/setup'
import { tryBind, waitUntilReady } from './portReady'
import { endChildTree as endOneChild } from '../../../lib/osCommand'
export { LLAMACPP_PORT_START, OLLAMA_DEFAULT_PORT, findFreePort, generateApiKey, waitUntilReady } from './portReady'
export type { FreePortOptions, ReadyOptions } from './portReady'
export { basaltServeCommand, buildBasaltConfig, llamacppServerCommand, ollamaServeCommand, strataLaunchCommand, strataPythonEnv, strataServeCommand, strataStopCommand, vllmServeCommand } from './engineCommands'
export type { BasaltConfigOptions } from './engineCommands'

/** Owner 2026-12-17: an engine leads its own process group on Linux/macOS
    (spawned detached), so a stop ends the whole group (the server and the
    helpers it started); a child that is no group leader falls back to the
    plain kill. Windows: endChildTree's taskkill /T as before. */
function endChildTree(child: { pid?: number; kill(signal?: NodeJS.Signals | number): boolean }, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      /* not a group leader, or gone: the plain kill below */
    }
  }
  endOneChild(child, signal)
}


/* ================= copilul motorului ================= */

/** §5: o linie de log e limitata la 500 de caractere in SetupProgress. */
export const LOG_LINE_MAX_CHARS = 500

export interface EngineRunSpec {
  engine: EngineId
  binary: string
  args: string[]
  /** env suplimentar peste process.env (ex. OLLAMA_HOST, §5 + row clarification) */
  env?: Record<string, string>
  port: number
  /** URL-ul de readiness (ollama: /api/version, llama.cpp: /health) */
  readyUrl: string
  onLog?: (line: string) => void
  signal?: AbortSignal
  timeoutMs?: number
  /** intervalul de polling al readiness-ului (default 250ms in waitUntilReady) */
  intervalMs?: number
  /** antete pe polling-ul de readiness (ex. Bearer pentru un /v1/models sau /health guardat) */
  readyHeaders?: Record<string, string>
  /** testul corpului JSON al raspunsului de readiness (vezi ReadyOptions.readyBody) */
  readyBody?: (body: unknown) => boolean
  /**
   * Fisierul in care copilul scrie stdout/stderr (trunchiat la fiecare pornire).
   * Cu el, copilul nu depinde de un pipe catre purr: dupa quit cu
   * keepEnginesRunning, un pipe inchis l-ar omori la prima linie de log
   * (EPIPE / SIGPIPE). logLines se citesc din fisier. Fara el: pipe-uri.
   */
  logFile?: string
  /**
   * Directorul de lucru al copilului. Basalt rezolva calea modelului in
   * basalt_config.json relativa la fisierul de config (docs/configuration/
   * models.md); cu cwd = folderul de config, aceeasi cale relativa functioneaza
   * si daca ar rezolva din cwd. Optional: celelalte motoare nu-l folosesc.
   */
  cwd?: string
}

export interface RunningEngine {
  engine: EngineId
  binary: string
  args: string[]
  env: Record<string, string>
  port: number
  baseUrl: string
  child: ChildProcess
  /** true cand stop() a cerut oprirea: un exit nu e un crash */
  stopping: boolean
  /** cate reporniri automate a facut (§6: max 1) */
  restarts: number
}

export type EngineRunEvent =
  | { kind: 'restart'; engine: EngineId; message: string }
  | { kind: 'crashed'; engine: EngineId; message: string }

export interface EngineRunnerOptions {
  onEvent?: (ev: EngineRunEvent) => void
}

/** Un alimentator de linii: bucati de text -> linii complete, <500 caractere, goale sarite. */
function lineFeeder(onLog: (line: string) => void): (chunk: string) => void {
  let buf = ''
  return (chunk: string) => {
    buf += chunk
    let idx: number
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '').trim()
      buf = buf.slice(idx + 1)
      if (line) onLog(line.slice(0, LOG_LINE_MAX_CHARS))
    }
    if (buf.length > LOG_LINE_MAX_CHARS * 4) {
      // o linie urcata fara \n nu trebuie sa tina memoria: taiata la limita
      onLog(buf.slice(0, LOG_LINE_MAX_CHARS))
      buf = ''
    }
  }
}

/** Stream-ul unui copil ca logLines (pipe-uri). Exportat: si runCommand (installers) il foloseste. */
export function streamLogs(child: ChildProcess, onLog?: (line: string) => void): void {
  if (!onLog) return
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue
    const feed = lineFeeder(onLog)
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => feed(chunk))
  }
}

/** logLines dintr-un fisier de log scris de copil: citit incremental cat traieste copilul. */
function tailLogFile(file: string, child: ChildProcess, onLog: (line: string) => void): void {
  const feed = lineFeeder(onLog)
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch {
    return
  }
  let pos = 0
  const buf = Buffer.alloc(64 * 1024)
  const drain = (): void => {
    for (;;) {
      let n = 0
      try {
        n = readSync(fd, buf, 0, buf.length, pos)
      } catch {
        return
      }
      if (n <= 0) return
      pos += n
      feed(buf.subarray(0, n).toString('utf8'))
    }
  }
  const timer = setInterval(drain, 100)
  timer.unref?.()
  const finish = (): void => {
    clearInterval(timer)
    drain()
    try {
      closeSync(fd)
    } catch {
      /* deja inchis */
    }
  }
  child.once('exit', finish)
  child.once('error', finish)
}

/** Row 55 (audit zone 4, F6): how long a quit waits after SIGTERM before
    it SIGKILLs an engine that is still alive. */
export const ENGINE_QUIT_GRACE_MS = 2000

/** Resolves when `child` has exited; SIGKILLs it after graceMs if it has
    not. The timer is unref'd: it never keeps a process alive by itself. */
export function killAfterGrace(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) endChildTree(child, 'SIGKILL')
      resolve()
    }, Math.max(0, graceMs))
    t.unref?.()
    child.once('exit', () => {
      clearTimeout(t)
      resolve()
    })
  })
}

/**
 * Motoarele pornite de purr: un copil per motor, stop = il omoara pe cel
 * pornit de purr (numai acela, §5), stopAll la quit (decizia 1.5). Un crash
 * neprogamat duce la cel mult O repornire automata; a doua oara e raportat
 * prin onEvent (toast-ul e al UI, row 21), niciodata o bucla de reporniri.
 */
export class EngineRunner {
  private readonly running = new Map<EngineId, RunningEngine>()
  private readonly specs = new Map<EngineId, EngineRunSpec>()
  /** motoarele cu un start in curs (inainte de ready): un al doilea start e refuzat */
  private readonly starting = new Set<EngineId>()
  /** toti copiii vii pornit de runner, si cei inca nepregatiti sau in repornire:
   *  stop/killAllNow ii omoara pe toti, nu ramane niciun orfan */
  private readonly live = new Map<ChildProcess, RunningEngine>()
  private readonly onEvent?: (ev: EngineRunEvent) => void

  constructor(opts: EngineRunnerOptions = {}) {
    this.onEvent = opts.onEvent
  }

  has(engine: EngineId): boolean {
    return this.running.has(engine)
  }

  /** pornit sau in curs de pornire (rezervat de un start neterminat) */
  busy(engine: EngineId): boolean {
    return this.running.has(engine) || this.starting.has(engine)
  }

  get(engine: EngineId): RunningEngine | undefined {
    return this.running.get(engine)
  }

  list(): RunningEngine[] {
    return [...this.running.values()]
  }

  /** Pornește un motor si il asteapta ready. Doua start-uri pe acelasi motor: eroare. */
  async start(spec: EngineRunSpec): Promise<RunningEngine> {
    if (this.running.has(spec.engine) || this.starting.has(spec.engine)) {
      throw new Error(`${spec.engine} is already started by purr; stop it first`)
    }
    // rezervat sincron: doua start-uri simultane nu pornesc doi copii (al doilea
    // l-ar fi suprascris pe primul in registru si primul ramanea orfan)
    this.starting.add(spec.engine)
    this.specs.set(spec.engine, spec)
    try {
      const rec = await this.launch(spec, 0)
      if (this.specs.get(spec.engine) !== spec) {
        // stop() a venit in timpul pornirii: copilul nu mai e al nimanui
        rec.stopping = true
        endChildTree(rec.child)
        await this.reapChild(rec.child)
        throw Object.assign(new Error(`${spec.engine} was stopped while starting`), { name: 'AbortError' })
      }
      this.running.set(spec.engine, rec)
      return rec
    } catch (e) {
      if (this.specs.get(spec.engine) === spec) {
        this.running.delete(spec.engine)
        this.specs.delete(spec.engine)
      } else if ((e as Error)?.name !== 'AbortError') {
        // copilul a murit pentru ca stop() l-a oprit: o anulare, nu un crash
        throw Object.assign(new Error(`${spec.engine} was stopped while starting`), { name: 'AbortError' })
      }
      throw e
    } finally {
      this.starting.delete(spec.engine)
    }
  }

  private spawnChild(spec: EngineRunSpec): ChildProcess {
    // §6: argv only (fara shell), 127.0.0.1 in args/env de catre caller
    if (spec.logFile) {
      mkdirSync(dirname(spec.logFile), { recursive: true })
      const fd = openSync(spec.logFile, 'w', 0o600)
      try {
        return spawn(spec.binary, spec.args, {
          env: { ...process.env, ...spec.env },
          stdio: ['ignore', fd, fd],
          windowsHide: true,
          // owner 2026-12-17: on Linux/macOS the engine leads its own process
          // group, so a Ctrl+C in the terminal purr runs from (or closing
          // that terminal) no longer kills it with purr: keepEnginesRunning
          // holds whatever way purr quits. Windows keeps its console rules.
          detached: process.platform !== 'win32',
          ...(spec.cwd ? { cwd: spec.cwd } : {}),
        })
      } finally {
        // copilul are copia lui; a noastra se inchide
        closeSync(fd)
      }
    }
    return spawn(spec.binary, spec.args, {
      env: { ...process.env, ...spec.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
    })
  }

  private async launch(spec: EngineRunSpec, restarts: number): Promise<RunningEngine> {
    // portul trebuie sa fie liber chiar acum: altfel readiness-ul ar primi
    // raspunsul procesului strain de pe el si purr l-ar lua drept al sau
    if (!(await tryBind(spec.port))) {
      throw new Error(`Port ${spec.port} on 127.0.0.1 is already used by another process; purr will not start ${spec.engine} on it`)
    }
    const child = this.spawnChild(spec)
    const rec: RunningEngine = {
      engine: spec.engine,
      binary: spec.binary,
      args: spec.args,
      env: { ...spec.env },
      port: spec.port,
      baseUrl: `http://127.0.0.1:${spec.port}`,
      child,
      stopping: false,
      restarts,
    }
    this.live.set(child, rec)
    // ultimele linii tinute pentru eroarea de mai jos (copilul care moare
    // inainte de ready trebuie sa spuna de ce)
    const recentLogs: string[] = []
    const logging = spec.onLog
      ? (line: string): void => {
          if (recentLogs.length >= 5) recentLogs.shift()
          recentLogs.push(line)
          spec.onLog!(line)
        }
      : (line: string): void => {
          if (recentLogs.length >= 5) recentLogs.shift()
          recentLogs.push(line)
        }
    if (spec.logFile) tailLogFile(spec.logFile, child, logging)
    else streamLogs(child, logging)
    // un spawn esuat (binar lipsa / neexecutabil) emite 'error', nu 'exit':
    // intra in cursa, altfel startul astepta timeout-ul readiness-ului (120 s)
    let notifySpawnError: (e: Error) => void = () => undefined
    const spawnFailed = new Promise<Error>((res) => {
      notifySpawnError = res
    })
    child.once('error', (e) => {
      this.live.delete(child)
      notifySpawnError(e as Error)
    })
    // intr-o cutie: TS nu urmareste atribuirea din callback-ul de exit
    const exitState: { info: { code: number | null; signal: NodeJS.Signals | null } | null } = { info: null }
    let notifyExit: () => void = () => undefined
    const exited = new Promise<void>((res) => {
      notifyExit = res
    })
    child.once('exit', (code, signal) => {
      this.live.delete(child)
      exitState.info = { code, signal }
      notifyExit()
      // dupa ce e in registrul runnerului, un exit nu programat e un crash:
      // cel mult o repornire automata (§6), apoi raportat
      if (!rec.stopping && this.running.get(spec.engine) === rec) {
        void this.handleUnexpectedExit(rec, code, signal)
      }
    })
    // polling-ul de readiness se opreste cand copilul moare (nu mai sondeaza
    // portul inca 120 s dupa un exit) sau cand callerul anuleaza
    const pollStop = new AbortController()
    const pollSignal = spec.signal ? AbortSignal.any([spec.signal, pollStop.signal]) : pollStop.signal
    const readyP = waitUntilReady(spec.readyUrl, {
      signal: pollSignal,
      timeoutMs: spec.timeoutMs,
      ...(spec.intervalMs !== undefined ? { intervalMs: spec.intervalMs } : {}),
      ...(spec.readyHeaders ? { headers: spec.readyHeaders } : {}),
      ...(spec.readyBody ? { readyBody: spec.readyBody } : {}),
    })
    // readyP are un handler (rejection-ul tarziu, dupa ce cursa s-a decis, nu e
    // ne-tratat)
    void readyP.catch(() => undefined)
    let outcome: 'ready' | 'exit' | Error
    try {
      outcome = await Promise.race([
        readyP.then(() => 'ready' as const),
        exited.then(() => 'exit' as const),
        spawnFailed,
      ])
    } catch (e) {
      // timeout sau anulare: copilul se omoara, nu ramane orphan
      rec.stopping = true
      endChildTree(child)
      await this.reapChild(child)
      throw e
    } finally {
      pollStop.abort()
    }
    if (outcome instanceof Error) {
      rec.stopping = true
      throw new Error(`${spec.engine} could not be started (${spec.binary}): ${outcome.message}`)
    }
    // un "ready" cu copilul deja mort a venit de la alt proces de pe port
    // (copilul nu s-a putut lega): nu e al nostru, nu se inregistreaza
    if (outcome === 'ready' && (exitState.info !== null || child.exitCode !== null || child.signalCode !== null)) {
      outcome = 'exit'
    }
    if (outcome === 'exit') {
      rec.stopping = true
      const why = exitState.info?.signal ?? `code ${exitState.info?.code ?? child.exitCode ?? '?'}`
      const tail = recentLogs.length > 0 ? ` Last output: ${recentLogs[recentLogs.length - 1]}` : ''
      throw new Error(`${spec.engine} exited before becoming ready (${why}).${tail}`)
    }
    // inregistrat de caller (start / repornire): un exit imediat dupa ready
    // e tratat ca crash, nu ca esec de launch
    return rec
  }

  private async handleUnexpectedExit(rec: RunningEngine, code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    if (rec.stopping || this.running.get(rec.engine) !== rec) return
    this.running.delete(rec.engine)
    const why = `exited with ${signal ?? `code ${code ?? '?'}`}`
    const spec = this.specs.get(rec.engine)
    if (!spec) return
    if (rec.restarts < 1) {
      // row 85 (F12): the restart claims the engine BEFORE the port check
      // awaits, so a start() landing in that window is refused instead of
      // spawning a second child for the same engine and port
      this.starting.add(rec.engine)
      let portFree = false
      try {
        portFree = await tryBind(rec.port)
      } catch {
        portFree = false
      }
      if (!portFree || this.specs.get(rec.engine) !== spec) {
        this.starting.delete(rec.engine)
        if (this.specs.get(rec.engine) !== spec) return // stopped meanwhile
        // portul a fost luat intre timp de alt proces: purr nu reporneste peste el
        // (readiness-ul ar raspunde de la procesul strain)
        this.specs.delete(rec.engine)
        this.onEvent?.({
          kind: 'crashed',
          engine: rec.engine,
          message: `${rec.engine} ${why}; port ${rec.port} is now used by another process, so purr does not restart it`,
        })
        return
      }
      // §6: cel mult o repornire automata
      rec.restarts += 1
      this.onEvent?.({
        kind: 'restart',
        engine: rec.engine,
        message: `${rec.engine} ${why}; restarting it once (purr restarts a crashed engine at most once)`,
      })
      try {
        const next = await this.launch(spec, rec.restarts)
        if (this.specs.get(rec.engine) !== spec) {
          // oprit (stop / quit) in timpul repornirii: nu ramane in viata
          next.stopping = true
          endChildTree(next.child)
          return
        }
        this.running.set(rec.engine, next)
      } catch (e) {
        if (this.specs.get(rec.engine) === spec) {
          this.specs.delete(rec.engine)
          this.onEvent?.({ kind: 'crashed', engine: rec.engine, message: `${rec.engine} did not come back after the restart: ${(e as Error).message}` })
        }
      } finally {
        this.starting.delete(rec.engine)
      }
      return
    }
    // a doua oara: raportat, nu repornit (toast-ul e al UI, row 21)
    this.specs.delete(rec.engine)
    this.onEvent?.({
      kind: 'crashed',
      engine: rec.engine,
      message: `${rec.engine} ${why} again; purr will not restart it in a loop`,
    })
  }

  private async reapChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        endChildTree(child, 'SIGKILL')
        resolve()
      }, 5000)
      child.once('exit', () => {
        clearTimeout(t)
        resolve()
      })
    })
  }

  /**
   * Opreste motorul pornit de purr (il omoara pe copilul sau, §5). Intoarce
   * false cand purr nu are un motor pornit pentru el: un server extern /
   * sistematic nu e omorat niciodata (row: "never killed, never replaced").
   */
  async stop(engine: EngineId): Promise<boolean> {
    // copiii acestui motor, si cel inca in pornire / repornire (doar ai runnerului)
    const recs = [...this.live.values()].filter((r) => r.engine === engine)
    const had = this.running.has(engine) || recs.length > 0
    this.running.delete(engine)
    this.specs.delete(engine)
    if (!had) return false
    for (const r of recs) {
      r.stopping = true
      endChildTree(r.child)
    }
    await Promise.all(recs.map((r) => this.reapChild(r.child)))
    return true
  }

  /** La quit (§1.5): SIGTERM imediat la toti copiii, registrele golite
      sincron. Row 55 (audit zone 4, F6): the returned promise waits up to
      graceMs for each child and SIGKILLs the survivors, so an engine that
      ignores SIGTERM no longer outlives purr (callers that do not await it
      keep the old fire-and-forget behaviour, plus the escalation). */
  killAllNow(graceMs: number = ENGINE_QUIT_GRACE_MS): Promise<void> {
    // si copiii inca in pornire sau in repornire: niciunul nu supravietuieste quit-ului
    const waits: Promise<void>[] = []
    for (const rec of this.live.values()) {
      rec.stopping = true
      endChildTree(rec.child)
      waits.push(killAfterGrace(rec.child, graceMs))
    }
    this.live.clear()
    this.running.clear()
    this.specs.clear()
    return Promise.all(waits).then(() => undefined)
  }
}
