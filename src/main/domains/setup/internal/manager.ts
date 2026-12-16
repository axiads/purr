/**
 * Row 19 (setup design §2.2, §5): managerul de instalare - task-uri
 * (install/download/start), progres throttled (4/s per task + fiecare schimbare
 * de faza, §2.2), inregistrarea endpoint-urilor in Settings.endpoints si
 * selectia modelului (Settings.defaultModel), stop/remove/cancel.
 *
 * NU importa electron: folderele, setarile, sondele de port si comanda copilului
 * vin pe deps (injectabile in teste). Validarea payload-urilor IPC e pura si
 * exportata (G19): un engine/model id necunoscut e refuzat, niciodata ghicit.
 *
 * Regle din row: un server Ollama sau Strata deja pe port e folosit ca atare,
 * niciodata omorat; un port tinut de alt server e raportat; motoarele pornite
 * de purr sunt omorate la quit cand keepEnginesRunning e off (decizia 1.5).
 * Row 20: strata/basalt/vllm se instaleaza si pornesc; Basalt/vLLM refuza cu
 * unsupportedReasonFor cand hardware-ul nu le suportă; un Strata pe care purr
 * nu l-a pornit nu e oprit niciodata (strata launch --stop doar pentru al sau).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { CatalogModel, EngineId, EngineStatus, HardwareReport, LocalModelInfo, ModelSource, SetupProbeResult, SetupProgress } from '../../../../shared/contracts/setup'
import type { Settings } from '../../../../shared/settings'
import { applyProbePortOverride, probePortsFromEnv } from '../../../../shared/testProbePorts'
import { ENGINE_IDS, defaultProbePort, defaultProbeStrataSignal, detectEngines } from './engines'
import { probeHardware } from './hardware'
import { loadCatalog } from './catalog'
import { isBasaltSupported, isVllmSupported, unsupportedReasonFor } from './recommend'
import { resolveVllmBinary } from './uv'
import { downloadHfModel, installBasalt, installLlamacpp, installOllama, installStrata, installVllm, listOllamaModels, pullOllamaModel, resolveHfFileSha } from './installers'
import { ENGINE_QUIT_GRACE_MS, EngineRunner, OLLAMA_DEFAULT_PORT, killAfterGrace, basaltServeCommand, buildBasaltConfig, findFreePort, generateApiKey, llamacppServerCommand, ollamaServeCommand, strataLaunchCommand, strataStopCommand, streamLogs, vllmServeCommand, waitUntilReady, type EngineRunEvent } from './runner'
import { type DownloadPayload, FILE_PATTERN, HF_FILE_ID, REPO_PATTERN, type RemovePayload, type ResolvedDownload, isPlainObject, parseStartPayload, readSidecarRepo, resolveDownloadTarget } from './managerPayloads'
import { ProgressThrottler } from './progressThrottler'
import { unapprovedModelsDirMessage } from './modelsDir'
export { parseCancelPayload, parseDownloadPayload, parseEnginePayload, parseRemovePayload, parseStartPayload, parseStopPayload, resolveDownloadTarget } from './managerPayloads'
export type { DownloadPayload, InstallPayload, RemovePayload, ResolvedDownload, StartPayload } from './managerPayloads'
export { PROGRESS_MIN_INTERVAL_MS, ProgressThrottler } from './progressThrottler'

/**
 * Row 20: toate cele cinci motoare sunt disponibile (ollama, llamacpp, strata,
 * basalt, vllm). Portul Strata folosit de purr pentru readiness/conexiune; 8080
 * e doar default-ul de productie (host/port sunt parametri, deps.strataPort).
 */
const STRATA_DEFAULT_PORT = 8080
/**
 * §0.4: launch-ul Strata download-eaza motorul + pack-ul (poate fi multi GB)
 * inainte de a servi; timeout-ul de readiness e generos ca sa acopere download-
 * ul. Anularea ramane calea de escape (rec.controller.signal).
 */
const STRATA_LAUNCH_TIMEOUT_MS = 30 * 60 * 1000
/**
 * `strata launch --stop` e un copil al lui purr ca oricare altul: stop() il
 * asteapta, iar unul care nu iese in acest timp e omorat, niciodata lasat in
 * urma ne-urmarit (review row 20: un --stop ne-asteptat si unref-uit a ramas
 * orfan dupa fiecare rulare a testelor).
 */
const STRATA_STOP_TIMEOUT_MS = 60 * 1000

export interface TaskRecord {
  taskId: string
  kind: SetupProgress['kind']
  controller: AbortController
  /** ultimele 200 de logLines (§5) */
  logs: string[]
  finished: boolean
  /** motorul unui task de start (evenimentele runnerului merg doar la el) */
  engine?: EngineId
}

export interface SetupManagerDeps {
  /** <userData>/engines */
  enginesDir: string
  /** <userData>/models sau settings.modelsDir (row 60: the custom one only
   *  once main approved it through the folder picker) */
  modelsDir: () => string
  /** row 60: the custom settings.modelsDir that was refused because main
   *  never approved it (modelsDir() is then the default), or null */
  modelsDirUnapproved?: () => string | null
  getSettings: () => Settings
  setSettings: (next: Settings) => Promise<Settings> | Settings
  sendProgress?: (p: SetupProgress) => void
  /** default: probeHardware */
  hardware?: () => Promise<HardwareReport>
  /** default: loadCatalog (din catalog.json) */
  catalog?: () => CatalogModel[]
  /** sonde de port; default: defaultProbePort (in teste: porturi de test) */
  probePort?: (baseUrl: string) => Promise<'ollama' | 'openai' | null>
  /** row 34 (C2): serverul de pe portul Strata isi dovedeste identitatea?
   *  default: defaultProbeStrataSignal (GET /health, "service": "strata") */
  probeStrataSignal?: (baseUrl: string) => Promise<boolean>
  /** portInUse: connect TCP brut; default: net.connect pe 127.0.0.1 */
  portInUse?: (baseUrl: string) => Promise<boolean>
  /** default: http://127.0.0.1:11434 (productie); testele injectioneaza un port liber */
  ollamaBaseUrl?: string
  /** portul Ollama pentru copilul pornit de purr; default 11434 (doar productie) */
  ollamaPort?: number
  /** construieste comanda copilului; testele injectioneazа node + script fake */
  buildCommand?: (
    engine: EngineId,
    ctx: {
      binary: string
      port?: number
      modelPath?: string
      context?: number
      apiKey?: string
      alias?: string
      family?: string
      model?: string
      configPath?: string
      keyFilePath?: string
      stop?: boolean
    },
  ) => { binary: string; args: string[]; env?: Record<string, string> }
  /** default: findFreePort */
  findPort?: (opts?: { startPort?: number }) => Promise<number>
  /** default: generateApiKey */
  apiKey?: () => string
  /** id-uri de task; default: randomUUID */
  newTaskId?: () => string
  /** default: PURR_SETUP_TEST_ORIGIN */
  testOrigin?: string | null
  /** default: http://127.0.0.1:8080 (productie); testele injectioneaza un port liber */
  strataBaseUrl?: string
  /** portul Strata pentru readiness/conexiune; default 8080 (doar productie) */
  strataPort?: number
  /** home pentru binarul strata + installer; default os.homedir() (teste: HOME temporal) */
  homeDir?: string
  /** XDG_DATA_HOME pentru installer-ul Strata (teste: director temporal) */
  xdgDataHome?: string
  /** PATH pentru rezolvarea uv/strata; default process.env.PATH (teste: un PATH temporal) */
  pathEnv?: string
  /** LOCALAPPDATA pentru binarul strata pe Windows */
  localAppData?: string
  /** binarul vllm (venv); default: resolveVllmBinary(enginesDir, platform) */
  vllmBinary?: string
  /** cat asteapta stop() comanda `strata launch --stop` inainte s-o omoare; default 60 s */
  strataStopTimeoutMs?: number
}

export interface SetupTaskResult {
  taskId: string
}

/**
 * Managerul: un singur exemplu in aplicatie (initSetupManager in ipc.ts),
 * constructibil in teste cu deps injectate. Toate canalele intoarc task-uri
 * sau booleene conform §2.2; esecurile asincroane ajung la UI prin fazele
 * 'error' ale progresului, refuzurile de validare prin reject-ul invoke-ului.
 */
/** Row 55 (audit zone 4, F4): finished task records kept for getTaskLogs. */
export const FINISHED_TASKS_KEPT = 50

export class SetupManager {
  private readonly deps: SetupManagerDeps
  private readonly runner: EngineRunner
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly throttlers = new Map<string, ProgressThrottler>()
  private sendProgress?: (p: SetupProgress) => void
  /** un Strata pornit de purr (R04: doar al sau poate fi oprit cu --stop) */
  private strataLaunchedByPurr = false
  private strataLaunchChild: ChildProcess | null = null
  private strataLaunching = false

  constructor(deps: SetupManagerDeps) {
    this.deps = deps
    this.sendProgress = deps.sendProgress
    this.runner = new EngineRunner({
      onEvent: (ev) => this.onRunnerEvent(ev),
    })
  }

  setProgressSink(send: (p: SetupProgress) => void): void {
    this.sendProgress = send
  }

  /* ---------- progres + taskuri ---------- */

  private throttlerFor(taskId: string): ProgressThrottler {
    let t = this.throttlers.get(taskId)
    if (!t) {
      t = new ProgressThrottler((p) => {
        this.sendProgress?.(p)
      })
      this.throttlers.set(taskId, t)
    }
    return t
  }

  private emit(taskId: string, kind: SetupProgress['kind'], phase: SetupProgress['phase'], extra: Partial<SetupProgress> = {}): void {
    const rec = this.tasks.get(taskId)
    if (rec?.finished && phase !== 'error') return
    this.throttlerFor(taskId).emit({ taskId, kind, phase, ...extra })
    if (phase === 'done' || phase === 'error' || phase === 'cancelled') {
      if (rec) rec.finished = true
      const t = this.throttlers.get(taskId)
      // fase terminala: trimisa imediat de throttler; golim registrul dupa
      queueMicrotask(() => {
        t?.dispose()
        this.throttlers.delete(taskId)
      })
    }
  }

  private logTo(taskId: string, line: string): void {
    const rec = this.tasks.get(taskId)
    if (!rec) return
    rec.logs.push(line)
    if (rec.logs.length > 200) rec.logs.shift()
  }

  getTaskLogs(taskId: string): string[] {
    return [...(this.tasks.get(taskId)?.logs ?? [])]
  }

  private newTask(kind: SetupProgress['kind']): TaskRecord {
    const taskId = this.deps.newTaskId ? this.deps.newTaskId() : `task-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const rec: TaskRecord = {
      taskId,
      kind,
      controller: new AbortController(),
      logs: [],
      finished: false,
    }
    this.tasks.set(taskId, rec)
    this.pruneFinishedTasks()
    return rec
  }

  /** Row 55 (audit zone 4, F4): at most FINISHED_TASKS_KEPT finished task
      records (and their logs) stay readable; older finished ones are dropped
      oldest first (the Map keeps insertion order). A running task is never
      dropped, and the newest finished ones keep their logs for the visible
      wizard cards. */
  private pruneFinishedTasks(): void {
    let finished = 0
    for (const r of this.tasks.values()) if (r.finished) finished++
    if (finished <= FINISHED_TASKS_KEPT) return
    for (const [id, r] of this.tasks) {
      if (finished <= FINISHED_TASKS_KEPT) break
      if (!r.finished) continue
      this.tasks.delete(id)
      finished--
    }
  }

  /** Test hook (row 55): how many task records the manager holds. */
  taskCount(): number {
    return this.tasks.size
  }

  /** §2.2: setup:cancel -> boolean. Taskul inexistent/sfarsit: false. */
  cancel(taskId: string): boolean {
    const rec = this.tasks.get(taskId)
    if (!rec || rec.finished) return false
    rec.controller.abort()
    return true
  }

  /** La quit (decizia 1.5): motoarele pornite de purr se omoara daca nu tin.
      Row 55 (audit zone 4, F6): SIGTERM now, then the returned promise waits
      up to graceMs for every child and SIGKILLs the survivors (the quit path
      awaits it, capped, like the MCP shutdown). */
  stopEnginesNow(graceMs?: number): Promise<void> {
    // un Strata pornit de purr: copilul de launch (daca inca trage) se omorta;
    // serverul detached al strata supravietuieste quit-ului (e gestionat de
    // strata, §0.4) si e oprit doar prin `strata launch --stop` (setup:stop)
    const child = this.strataLaunchChild
    this.strataLaunchChild = null
    const waits: Promise<void>[] = []
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill()
      waits.push(killAfterGrace(child, graceMs ?? ENGINE_QUIT_GRACE_MS))
    }
    waits.push(this.runner.killAllNow(graceMs))
    return Promise.all(waits).then(() => undefined)
  }

  private onRunnerEvent(ev: EngineRunEvent): void {
    // doar taskul de start al ACELUIASI motor, inca in curs; o repornire nu e
    // o eroare (mesaj de faza 'start'), un crash definitiv e
    for (const rec of this.tasks.values()) {
      if (!rec.finished && rec.kind === 'start-engine' && rec.engine === ev.engine) {
        if (ev.kind === 'crashed') this.emit(rec.taskId, rec.kind, 'error', { message: ev.message })
        else this.emit(rec.taskId, rec.kind, 'start', { message: ev.message })
        return
      }
    }
    // Row 21 (row 19 F12): un crash dupa ce task-ul de start s-a incheiat nu
    // are task al lui; ajunge la UI ca setup:progress 'error' cu un taskId
    // sintetic (crash:<engine>) pe care renderer-ul il da in toast (nu se
    // poate potrivi cu niciun rand de task afisat).
    if (ev.kind === 'crashed') {
      this.sendProgress?.({
        taskId: `crash:${ev.engine}`,
        kind: 'start-engine',
        phase: 'error',
        message: ev.message,
      })
    }
  }

  /* ---------- stari externe ---------- */

  /** row 21: setup:probe trece prin manager: statusurile se completeaza din
   * registrul runner-ului, asa cum manager-ul arata motoarele pornite de purr. */
  async probe(): Promise<SetupProbeResult> {
    const hardware = await this.hardware()
    const engines = await this.detectWithRunner(hardware)
    const unapproved = this.unapprovedModelsDir()
    return { hardware, engines, ...(unapproved ? { modelsDirUnapproved: unapproved } : {}) }
  }

  /** row 60: the refused custom models folder (not approved), or null */
  private unapprovedModelsDir(): string | null {
    const u = this.deps.modelsDirUnapproved ? this.deps.modelsDirUnapproved() : null
    return typeof u === 'string' && u !== '' ? u : null
  }

  private async engineStatuses(): Promise<EngineStatus[]> {
    return this.detectWithRunner(await this.hardware())
  }

  private async detectWithRunner(hardware: HardwareReport): Promise<EngineStatus[]> {
    const statuses = await detectEngines({
      platform: hardware.platform,
      enginesDir: this.deps.enginesDir,
      hardware,
      ...(this.deps.probePort ? { probePort: this.deps.probePort } : {}),
      ...(this.deps.probeStrataSignal ? { probeStrataSignal: this.deps.probeStrataSignal } : {}),
      // strata traieste in ~/.local/bin (locatia documentata, row 20); detectEngines
      // nu are un default os.homedir(), deci il dam noi. Testele injectioneaza un
      // home temporal + PATH gol ca sa nu ajunga vreodata pe masina realului.
      homeDir: this.deps.homeDir ?? homedir(),
      ...(this.deps.pathEnv !== undefined ? { pathEnv: this.deps.pathEnv } : {}),
      ...(this.deps.localAppData !== undefined ? { localAppData: this.deps.localAppData } : {}),
    })
    // Motoarele pornite de purr traiesc pe porturi dinamice (llamacpp/basalt/
    // vllm); detectEngines sondeaza doar porturile fixe ale lui ollama/strata,
    // deci statusurile se completeaza din registrul runner-ului: manager-ul
    // arata ce ruleaza purr efectiv (row 21: butonul Stop exista doar pe
    // motoarele in rulare).
    for (const s of statuses) {
      const run = this.runner.get(s.id)
      if (run && !run.stopping) {
        s.running = true
        s.baseUrl = run.baseUrl
        // row 34 (C1): the runner registry is the source of "purr started
        // this"; the Stop button is offered for those children only
        s.startedByPurr = true
      }
    }
    // row 34 (C1): strata lives across launches; the flag remembers whether
    // THIS purr process started it (stopStrata refuses a foreign server the
    // same way, row 20 / C2)
    const strata = statuses.find((s) => s.id === 'strata')
    if (strata && this.strataLaunchedByPurr === true) strata.startedByPurr = true
    return statuses
  }

  private hardware(): Promise<HardwareReport> {
    return this.deps.hardware ? this.deps.hardware() : probeHardware({ modelsDir: this.deps.modelsDir() })
  }

  private ollamaBase(): string {
    // row 39: deps.ollamaBaseUrl (testele injectioneaza un port liber) manda;
    // altfel e portul default, care in modul hidden de test poate fi mutat pe
    // portul efemer al fake-urilor suitei (PURR_TEST_PROBE_PORTS, onorat DOAR
    // cu PURR_TEST_HIDDEN=1); productia pastreaza 11434.
    return this.deps.ollamaBaseUrl
      ?? applyProbePortOverride(`http://127.0.0.1:${OLLAMA_DEFAULT_PORT}`, probePortsFromEnv(process.env))
  }

  /**
   * Row clarification: daca pe portul Ollama raspunde deja un server Ollama,
   * e folosit ca atare (niciodata omorat/inlocuit); alt port tinut de altceva
   * e raportat, nu omorat (§8).
   */
  private async existingOllamaServer(): Promise<{ baseUrl: string } | 'occupied' | null> {
    const base = this.ollamaBase()
    const probe = this.deps.probePort ?? defaultProbePort
    const shape = await probe(base)
    if (shape === 'ollama') return { baseUrl: base }
    const inUse = this.deps.portInUse ?? (async (u: string) => tcpPortInUse(u))
    if (await inUse(base)) return 'occupied'
    return null
  }

  /* ---------- inregistrare endpoint + selectie model (§5) ---------- */

  private async registerEndpoint(
    ep: { id: string; kind: 'ollama' | 'openai'; baseUrl: string; label: string; apiKey?: string },
    modelId: string | null,
  ): Promise<void> {
    const settings = this.deps.getSettings()
    const endpoints = settings.endpoints.filter((e) => e.id !== ep.id)
    endpoints.push({
      id: ep.id,
      kind: ep.kind,
      baseUrl: ep.baseUrl,
      label: ep.label,
      detected: 'manual',
      online: true,
      ...(ep.apiKey ? { apiKey: ep.apiKey } : {}),
    })
    const next: Settings = {
      ...settings,
      endpoints,
      ...(modelId !== null ? { defaultModel: modelId } : {}),
    }
    await this.deps.setSettings(next)
  }

  /* ---------- install (§5) ---------- */

  install(engineInput: EngineId): SetupTaskResult {
    if (!ENGINE_IDS.includes(engineInput)) {
      throw new Error(`Invalid setup install payload: unknown engine '${String(engineInput)}'`)
    }
    const rec = this.newTask('install-engine')
    const kind = rec.kind
    const signal = rec.controller.signal
    void (async () => {
      this.emit(rec.taskId, kind, 'queued')
      try {
        const hardware = await this.hardware()
        // row 20: Basalt/vLLM refuza cu unsupportedReasonFor cand hardware-ul nu le suportă
        if (engineInput === 'basalt' && !isBasaltSupported(hardware)) {
          throw new Error(unsupportedReasonFor('basalt', hardware) ?? 'Basalt is not supported on this machine')
        }
        if (engineInput === 'vllm' && !isVllmSupported(hardware)) {
          throw new Error(unsupportedReasonFor('vllm', hardware) ?? 'vLLM is not supported on this machine')
        }
        const opts = {
          enginesDir: this.deps.enginesDir,
          hardware,
          signal,
          ...(this.deps.testOrigin !== undefined ? { testOrigin: this.deps.testOrigin } : {}),
          ...(this.deps.pathEnv !== undefined ? { pathEnv: this.deps.pathEnv } : {}),
          ...(this.deps.homeDir !== undefined ? { homeDir: this.deps.homeDir } : {}),
          ...(this.deps.xdgDataHome !== undefined ? { xdgDataHome: this.deps.xdgDataHome } : {}),
          ...(this.deps.localAppData !== undefined ? { localAppData: this.deps.localAppData } : {}),
          onProgress: (phase: SetupProgress['phase'], message?: string, bytes?: { done: number; total: number }) => {
            this.emit(rec.taskId, kind, phase, {
              ...(message ? { message } : {}),
              ...(bytes ? { bytesDone: bytes.done, bytesTotal: bytes.total } : {}),
            })
          },
        }
        const result =
          engineInput === 'ollama'
            ? await installOllama(opts)
            : engineInput === 'llamacpp'
              ? await installLlamacpp(opts)
              : engineInput === 'strata'
                ? await installStrata(opts)
                : engineInput === 'basalt'
                  ? await installBasalt(opts)
                  : await installVllm(opts)
        this.logTo(rec.taskId, `installed ${result.binary}`)
        this.emit(rec.taskId, kind, 'done', { message: `${engineInput} ${result.version} installed` })
      } catch (e) {
        this.failTask(rec, kind, e)
      }
    })()
    return { taskId: rec.taskId }
  }

  private failTask(rec: TaskRecord, kind: SetupProgress['kind'], e: unknown): void {
    if ((e as Error)?.name === 'AbortError' || rec.controller.signal.aborted) {
      this.emit(rec.taskId, kind, 'cancelled', { message: 'Cancelled' })
      return
    }
    this.emit(rec.taskId, kind, 'error', { message: (e as Error)?.message ?? String(e) })
  }

  /* ---------- download (§5) ---------- */

  download(payload: DownloadPayload): SetupTaskResult {
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    const target = resolveDownloadTarget(payload, catalog)
    const rec = this.newTask('download-model')
    const kind = rec.kind
    const signal = rec.controller.signal
    void (async () => {
      this.emit(rec.taskId, kind, 'queued')
      try {
        if (target.source.kind === 'ollama') {
          await this.pullTask(rec, target.source, signal)
        } else if (target.source.kind === 'strata') {
          // row 20: download-ul unui model Strata ruleaza launch-ul si lasa
          // serverul pregatit + inregistrat (aceeasi cale ca start, §5)
          await this.ensureStrataRunning(rec, target.source.family, target.source.model, target.label)
        } else {
          const note = await this.hfDownloadTask(rec, target, signal)
          if (note) {
            this.emit(rec.taskId, kind, 'done', { message: `${target.label} downloaded. ${note}` })
            return
          }
        }
        this.emit(rec.taskId, kind, 'done', { message: `${target.label} downloaded` })
      } catch (e) {
        this.failTask(rec, kind, e)
      }
    })()
    return { taskId: rec.taskId }
  }

  private async pullTask(rec: TaskRecord, source: Extract<ModelSource, { kind: 'ollama' }>, signal: AbortSignal): Promise<void> {
    const kind = rec.kind
    // pull-ul merge impotriva unui server Ollama: cel pornit de purr sau unul
    // de sistem care raspunde deja pe port (folosit ca atare, row)
    const running = this.runner.get('ollama')
    let base: string | null = running ? running.baseUrl : null
    if (!base) {
      const existing = await this.existingOllamaServer()
      if (existing && typeof existing === 'object') base = existing.baseUrl
    }
    if (!base) {
      throw new Error('Ollama is not running; start it first (setup:start ollama)')
    }
    try {
      await pullOllamaModel({
        baseUrl: base,
        tag: source.tag,
        signal,
        onEvent: (ev) => {
          this.emit(rec.taskId, kind, 'download', {
            message: ev.status,
            ...(typeof ev.total === 'number' && ev.total > 0 ? { bytesTotal: ev.total } : {}),
            ...(typeof ev.completed === 'number' ? { bytesDone: ev.completed } : {}),
          })
        },
      })
    } catch (e) {
      if ((e as Error)?.name === 'AbortError' || signal.aborted) {
        // §8: "User cancels an Ollama pull -> request aborted; the manager
        // shows the partial state from /api/tags" (row: pick-ul randului)
        try {
          const names = await listOllamaModels(base)
          this.emit(rec.taskId, kind, 'cancelled', {
            message: `Pull cancelled; models in Ollama now: ${names.length > 0 ? names.join(', ') : 'none'}`,
          })
        } catch {
          this.emit(rec.taskId, kind, 'cancelled', { message: 'Pull cancelled' })
        }
        rec.finished = true
        return
      }
      throw e
    }
  }

  /** Resolves to the row 60 notice when a custom models folder was refused
      (the file went to the default folder instead), else null. */
  private async hfDownloadTask(rec: TaskRecord, target: ResolvedDownload, signal: AbortSignal): Promise<string | null> {
    const kind = rec.kind
    // row 60: one folder for the whole task (the download, the sidecar), read
    // once; an unapproved custom folder was already replaced by the default
    const modelsDir = this.deps.modelsDir()
    const unapproved = this.unapprovedModelsDir()
    const note = unapproved ? unapprovedModelsDirMessage(unapproved, modelsDir) : null
    if (note) {
      this.logTo(rec.taskId, note)
      this.emit(rec.taskId, kind, 'download', { message: note })
    }
    const source = target.source as Extract<ModelSource, { kind: 'hf' }>
    const settings = this.deps.getSettings()
    const headers = settings.hfToken ? { Authorization: `Bearer ${settings.hfToken}` } : undefined
    // row clarification: modelul de catalog isi foloseste sha256-ul din catalog;
    // un download custom il ia din tree API (lfs.oid, §0.7)
    const sha256 =
      target.fromCatalog && source.sha256
        ? source.sha256
        : await resolveHfFileSha(source.repo, source.file, {
            signal,
            ...(this.deps.testOrigin !== undefined ? { testOrigin: this.deps.testOrigin } : {}),
            ...(headers ? { headers } : {}),
          })
    this.emit(rec.taskId, kind, 'download', { message: `Downloading ${source.file}` })
    const dest = await downloadHfModel({
      repo: source.repo,
      file: source.file,
      sha256,
      modelsDir,
      signal,
      ...(settings.hfToken ? { hfToken: settings.hfToken } : {}),
      ...(this.deps.testOrigin !== undefined ? { testOrigin: this.deps.testOrigin } : {}),
      onProgress: (done, total) => {
        this.emit(rec.taskId, kind, 'download', { bytesDone: done, ...(total > 0 ? { bytesTotal: total } : {}) })
      },
    })
    this.logTo(rec.taskId, `downloaded ${dest}`)
    if (!target.fromCatalog) {
      // Row 21: sidecar best-effort ca managerul sa-si aminteasca repo-ul la
      // listare; un esec de scriere nu anuleaza un download reusit.
      const baseName = basename(source.file)
      try {
        writeFileSync(
          join(modelsDir, `${baseName}.purr.json`),
          JSON.stringify({ repo: source.repo, file: source.file, sha256, downloadedAt: new Date().toISOString() }),
        )
      } catch {
        /* sidecar informativ: lista cade pe hf:local/<fisier> */
      }
    }
    return note
  }

  /* ---------- start (§5) ---------- */

  start(engineInput: EngineId, modelId?: string): SetupTaskResult {
    // parseStartPayload refuza un engine necunoscut (G19), niciodata ghicit
    const parsed = parseStartPayload({ engine: engineInput, ...(modelId !== undefined ? { modelId } : {}) })
    const rec = this.newTask('start-engine')
    rec.engine = engineInput
    const kind = rec.kind
    void (async () => {
      this.emit(rec.taskId, kind, 'queued')
      try {
        const hardware = await this.hardware()
        // row 20: Basalt/vLLM refuza cu unsupportedReasonFor cand hardware-ul nu le suportă
        if (engineInput === 'basalt' && !isBasaltSupported(hardware)) {
          throw new Error(unsupportedReasonFor('basalt', hardware) ?? 'Basalt is not supported on this machine')
        }
        if (engineInput === 'vllm' && !isVllmSupported(hardware)) {
          throw new Error(unsupportedReasonFor('vllm', hardware) ?? 'vLLM is not supported on this machine')
        }
        const result =
          engineInput === 'ollama'
            ? await this.startOllama(rec, parsed.modelId)
            : engineInput === 'llamacpp'
              ? await this.startLlamacpp(rec, parsed.modelId)
              : engineInput === 'strata'
                ? await this.startStrata(rec, parsed.modelId)
                : engineInput === 'basalt'
                  ? await this.startBasalt(rec, parsed.modelId)
                  : await this.startVllm(rec, parsed.modelId)
        this.emit(rec.taskId, kind, 'done', result)
      } catch (e) {
        this.failTask(rec, kind, e)
      }
    })()
    return { taskId: rec.taskId }
  }

  private async startOllama(rec: TaskRecord, modelId?: string): Promise<Partial<SetupProgress>> {
    if (this.runner.busy('ollama')) {
      throw new Error('Ollama is already started by purr; stop it first')
    }
    this.emit(rec.taskId, rec.kind, 'start', { message: 'Checking for an Ollama server on the port' })
    const existing = await this.existingOllamaServer()
    if (existing === 'occupied') {
      // §8: raportat, nu omorat (row: "a port held by a non-Ollama server is reported")
      throw new Error(
        `Port ${new URL(this.ollamaBase()).port || 'default'} on 127.0.0.1 is already used by another server; purr will not stop it`,
      )
    }
    if (existing) {
      // row: un server Ollama existent e folosit ca atare, niciodata inlocuit
      await this.registerEndpoint(
        { id: 'purr:ollama', kind: 'ollama', baseUrl: existing.baseUrl, label: 'purr Ollama' },
        modelId ? this.ollamaModelName(modelId) : null,
      )
      return { message: `Using the Ollama server already running at ${existing.baseUrl}` }
    }
    const statuses = await this.engineStatuses()
    const status = statuses.find((s) => s.id === 'ollama')
    if (!status || !status.binary || status.installed === 'none') {
      throw new Error('Ollama is not installed; install it first (setup:install ollama)')
    }
    const port = this.deps.ollamaPort ?? OLLAMA_DEFAULT_PORT
    const cmd = this.deps.buildCommand
      ? this.deps.buildCommand('ollama', { binary: status.binary, port })
      : ollamaServeCommand(status.binary, port)
    this.emit(rec.taskId, rec.kind, 'start', { message: `Starting Ollama on 127.0.0.1:${port}` })
    const engine = await this.runner.start({
      engine: 'ollama',
      binary: cmd.binary,
      args: cmd.args,
      ...(cmd.env ? { env: cmd.env } : {}),
      port,
      readyUrl: `http://127.0.0.1:${port}/api/version`,
      // un fisier, nu un pipe: cu keepEnginesRunning copilul supravietuieste quit-ului
      logFile: join(this.deps.enginesDir, 'logs', 'ollama.log'),
      signal: rec.controller.signal,
      onLog: (line) => {
        this.logTo(rec.taskId, line)
        this.emit(rec.taskId, rec.kind, 'start', { logLine: line })
      },
    })
    await this.registerEndpoint(
      { id: 'purr:ollama', kind: 'ollama', baseUrl: engine.baseUrl, label: 'purr Ollama' },
      modelId ? this.ollamaModelName(modelId) : null,
    )
    return { message: `Ollama is running at ${engine.baseUrl}` }
  }

  private async startLlamacpp(rec: TaskRecord, modelId?: string): Promise<Partial<SetupProgress>> {
    if (this.runner.busy('llamacpp')) {
      throw new Error('llamacpp is already started by purr; stop it first')
    }
    if (!modelId) {
      throw new Error('llama.cpp needs a model to start; choose one (setup:start llamacpp <modelId>)')
    }
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    // Row 21 (README item (c)): id-ul poate fi si `hf:<repo>/<fisier.gguf>` -
    // un GGUF custom (sau de catalog) deja descarcat in modelsDir; doar
    // basename-ul conteaza. Orice alta forma e inca refuzata (G19).
    let sourceFile: string
    let context: number
    const customId = HF_FILE_ID.exec(modelId)
    if (customId) {
      const filePath = customId[2]
      if (!FILE_PATTERN.test(filePath) || filePath.split('/').includes('..') || !/\.gguf$/i.test(filePath)) {
        throw new Error(`Unknown model id '${modelId}' for llama.cpp`)
      }
      sourceFile = filePath
      const byName = catalog.find(
        (m) => m.engine === 'llamacpp' && m.source.kind === 'hf' && basename(m.source.file) === basename(filePath),
      )
      // contextul: intrarea de catalog cu acelasi basename, altfel 0 = il
      // decide modelul (§0.3)
      context = byName ? byName.context : 0
    } else {
      const model = catalog.find((m) => m.id === modelId)
      if (!model || model.engine !== 'llamacpp' || model.source.kind !== 'hf') {
        throw new Error(`Unknown model id '${modelId}' for llama.cpp`)
      }
      sourceFile = model.source.file
      context = model.context
    }
    const statuses = await this.engineStatuses()
    const status = statuses.find((s) => s.id === 'llamacpp')
    if (!status || !status.binary || status.installed === 'none') {
      throw new Error('llama.cpp is not installed; install it first (setup:install llamacpp)')
    }
    const modelPath = join(this.deps.modelsDir(), basename(sourceFile))
    if (!existsSync(modelPath)) {
      throw new Error(`The model ${basename(sourceFile)} is not downloaded yet; download it first (setup:download ${modelId})`)
    }
    const port = await (this.deps.findPort ?? findFreePort)({ startPort: 8090 })
    const apiKey = this.deps.apiKey ? this.deps.apiKey() : generateApiKey()
    // numele modelului: id-ul din /v1/models (--alias) si Settings.defaultModel
    const modelName = basename(sourceFile).replace(/\.gguf$/i, '')
    const cmd = this.deps.buildCommand
      ? this.deps.buildCommand('llamacpp', { binary: status.binary, port, modelPath, context, apiKey, alias: modelName })
      : llamacppServerCommand(status.binary, { modelPath, port, context, apiKey, alias: modelName })
    this.emit(rec.taskId, rec.kind, 'start', { message: `Starting llama-server on 127.0.0.1:${port}` })
    const engine = await this.runner.start({
      engine: 'llamacpp',
      binary: cmd.binary,
      args: cmd.args,
      ...(cmd.env ? { env: cmd.env } : {}),
      port,
      readyUrl: `http://127.0.0.1:${port}/health`,
      logFile: join(this.deps.enginesDir, 'logs', 'llamacpp.log'),
      signal: rec.controller.signal,
      onLog: (line) => {
        this.logTo(rec.taskId, line)
        this.emit(rec.taskId, rec.kind, 'start', { logLine: line })
      },
    })
    // §5: endpoint manual in Settings.endpoints, apiKey inclus (§1.7);
    // sonda existenta de provideri il vede la urmatoarea probe (endpoints manuale)
    await this.registerEndpoint(
      { id: 'purr:llamacpp', kind: 'openai', baseUrl: engine.baseUrl, label: 'purr llama.cpp', apiKey },
      modelName,
    )
    return { message: `llama-server is running at ${engine.baseUrl}` }
  }

  /* ---------- strata (§0.4, §5, row 20) ---------- */

  private strataPort(): number {
    return this.deps.strataPort ?? STRATA_DEFAULT_PORT
  }

  private strataBase(): string {
    // row 39: ca la ollamaBase - un deps injectat manda, portul default al
    // productiei (8080) poate fi mutat de override-ul de test (hidden only)
    return this.deps.strataBaseUrl
      ?? applyProbePortOverride(`http://127.0.0.1:${this.strataPort()}`, probePortsFromEnv(process.env))
  }

  private async startStrata(rec: TaskRecord, modelId?: string): Promise<Partial<SetupProgress>> {
    let family: string | null = null
    let model: string | null = null
    let fallback: string | null = null
    if (modelId) {
      const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
      const m = catalog.find((x) => x.id === modelId)
      if (!m || m.engine !== 'strata' || m.source.kind !== 'strata') {
        throw new Error(`Unknown model id '${modelId}' for strata`)
      }
      family = m.source.family
      model = m.source.model
      fallback = m.label
    }
    return this.ensureStrataRunning(rec, family, model, fallback)
  }

  /**
   * §5 / row 20: download-ul si start-ul unui model Strata sunt aceeasi cale -
   * launch-ul ruleaza serverul, care e inregistrat ca endpoint manual. Un Strata
   * care raspunde deja, pe care purr nu l-a pornit, e folosit ca atare (R04) si
   * nu e oprit niciodata; altfel se lanseaza motorul + pack-ul cu comanda din row.
   */
  private async ensureStrataRunning(
    rec: TaskRecord,
    family: string | null,
    model: string | null,
    fallbackModel: string | null,
  ): Promise<Partial<SetupProgress>> {
    const base = this.strataBase()
    const probe = this.deps.probePort ?? defaultProbePort
    const strataSignal = this.deps.probeStrataSignal ?? defaultProbeStrataSignal
    const logPhase: SetupProgress['phase'] = rec.kind === 'download-model' ? 'download' : 'start'
    if ((await probe(base)) === 'openai') {
      // row 34 (C2): un server de pe port e Strata doar cand isi dovedeste
      // identitatea (/health cu "service": "strata"), verificat inainte de
      // lansare. Fara semnal e randul generic "OpenAI-compatible server on
      // :8080": purr nu il eticheteaza Strata si nu il opreste (R04 ramane
      // valabil pentru ce este: un server strain nu e omorat niciodata).
      if (!(await strataSignal(base))) {
        throw new Error(
          `The server at ${base} does not prove it is Strata (GET /health has no "service": "strata"); ` +
            'purr will not use it as Strata or stop it. Free the port or choose another engine.',
        )
      }
      // R04: un Strata existent e folosit ca atare, niciodata omorat
      const modelName = await this.openaiModelId(base, fallbackModel)
      await this.registerEndpoint({ id: 'purr:strata', kind: 'openai', baseUrl: base, label: 'purr Strata' }, modelName)
      return { message: `Using the Strata server already running at ${base}` }
    }
    if (!family || !model) {
      throw new Error('strata needs a model to launch; choose one (setup:start strata <modelId>)')
    }
    if (this.strataLaunching) {
      throw new Error('strata is already being launched by purr; wait for it')
    }
    const statuses = await this.engineStatuses()
    const status = statuses.find((s) => s.id === 'strata')
    if (!status || !status.binary || status.installed === 'none') {
      throw new Error('strata is not installed; install it first (setup:install strata)')
    }
    this.strataLaunching = true
    try {
      const port = this.strataPort()
      const cmd = this.deps.buildCommand
        ? this.deps.buildCommand('strata', { binary: status.binary, port, family, model })
        : strataLaunchCommand(status.binary, { family, model })
      this.emit(rec.taskId, rec.kind, logPhase, { message: `Launching Strata ${family}/${model}` })
      await this.launchStrataProcess(rec, cmd, base, logPhase)
      this.strataLaunchedByPurr = true
      const modelName = await this.openaiModelId(base, fallbackModel)
      await this.registerEndpoint({ id: 'purr:strata', kind: 'openai', baseUrl: base, label: 'purr Strata' }, modelName)
      return { message: `Strata is running at ${base}` }
    } finally {
      this.strataLaunching = false
    }
  }

  /**
   * §0.4: `strata launch` download-eaza motorul + pack-ul, serveste, afiseaza
   * adresa si RETURN (serverul e gestionat de strata, detached). Timeout generos
   * (download-uri mari); un exit non-zero inainte de readiness e esecul lansarii,
   * un exit 0 lasa readiness-ul sa confirme serverul.
   */
  private async launchStrataProcess(
    rec: TaskRecord,
    cmd: { binary: string; args: string[]; env?: Record<string, string> },
    base: string,
    logPhase: SetupProgress['phase'],
  ): Promise<void> {
    const child = spawn(cmd.binary, cmd.args, {
      env: { ...process.env, ...(cmd.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.strataLaunchChild = child
    const recentLogs: string[] = []
    streamLogs(child, (line) => {
      if (recentLogs.length >= 5) recentLogs.shift()
      recentLogs.push(line)
      this.logTo(rec.taskId, line)
      this.emit(rec.taskId, rec.kind, logPhase, { logLine: line })
    })
    try {
      await Promise.race([
        waitUntilReady(`${base}/v1/models`, { signal: rec.controller.signal, timeoutMs: STRATA_LAUNCH_TIMEOUT_MS }),
        new Promise<never>((_, reject) => {
          child.once('error', (e) => reject(new Error(`strata could not be started (${cmd.binary}): ${(e as Error).message}`)))
          child.once('exit', (code, signal) => {
            // exit 0 cu serverul detached: readiness-ul confirma; nu rejectăm aici
            if (code === 0 && signal === null) return
            const tail = recentLogs.length > 0 ? recentLogs[recentLogs.length - 1] : ''
            reject(new Error(`strata launch ${signal ?? `exited with code ${code ?? '?'}`}${tail ? `. Last output: ${tail}` : ''}`))
          })
        }),
      ])
    } catch (e) {
      child.kill()
      throw e
    }
  }

  /** id-ul modelului din GET /v1/models, sau fallback-ul dat (serverul e fara key). */
  private async openaiModelId(base: string, fallback: string | null): Promise<string | null> {
    try {
      const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(3000) })
      if (res.ok) {
        const data = (await res.json()) as { data?: unknown }
        const first = Array.isArray(data.data) ? data.data[0] : null
        const id =
          first && typeof first === 'object' && typeof (first as { id?: unknown }).id === 'string'
            ? (first as { id: string }).id
            : ''
        if (id) return id
      }
    } catch {
      // serverul nu a raspuns: folosim fallback-ul
    }
    return fallback
  }

  /* ---------- basalt (§0.5, §5, row 20) ---------- */

  private async startBasalt(rec: TaskRecord, modelId?: string): Promise<Partial<SetupProgress>> {
    if (this.runner.busy('basalt')) {
      throw new Error('basalt is already started by purr; stop it first')
    }
    if (!modelId) {
      throw new Error('basalt needs a model to start; choose one (setup:start basalt <modelId>)')
    }
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    const model = catalog.find((m) => m.id === modelId)
    if (!model || model.engine !== 'basalt' || model.source.kind !== 'hf') {
      throw new Error(`Unknown model id '${modelId}' for basalt`)
    }
    const statuses = await this.engineStatuses()
    const status = statuses.find((s) => s.id === 'basalt')
    if (!status || !status.binary || status.installed === 'none') {
      throw new Error('basalt is not installed; install it first (setup:install basalt)')
    }
    const modelPath = join(this.deps.modelsDir(), basename(model.source.file))
    if (!existsSync(modelPath)) {
      throw new Error(`The model ${model.label} is not downloaded yet; download it first (setup:download ${model.id})`)
    }
    const port = await (this.deps.findPort ?? findFreePort)({ startPort: 8090 })
    const apiKey = this.deps.apiKey ? this.deps.apiKey() : generateApiKey()
    const alias = basename(model.source.file).replace(/\.basalt$/i, '')
    // §5: basalt_config.json + fisier de cheie 0600 intr-un folder de runtime
    const runDir = join(this.deps.enginesDir, 'run', 'basalt')
    mkdirSync(runDir, { recursive: true })
    const configPath = join(runDir, 'basalt_config.json')
    const keyFilePath = join(runDir, 'api-key')
    const config = buildBasaltConfig({ modelPath, configDir: runDir, alias, maxContext: model.context, port })
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
    writeFileSync(keyFilePath, `${apiKey}\n`, { mode: 0o600 })
    chmodSync(keyFilePath, 0o600)
    const cmd = this.deps.buildCommand
      ? this.deps.buildCommand('basalt', { binary: status.binary, port, configPath, keyFilePath })
      : basaltServeCommand(status.binary, { configPath, keyFilePath })
    this.emit(rec.taskId, rec.kind, 'start', { message: `Starting basalt on 127.0.0.1:${port}` })
    const engine = await this.runner.start({
      engine: 'basalt',
      binary: cmd.binary,
      args: cmd.args,
      ...(cmd.env ? { env: cmd.env } : {}),
      port,
      readyUrl: `http://127.0.0.1:${port}/health`,
      cwd: runDir,
      // /health poate fi guardat de cheie; trimitem Bearer ca readiness sa
      // raspunda 200 {loaded:true} si daca serverul cere cheia
      readyHeaders: { Authorization: `Bearer ${apiKey}` },
      // §5: ready cand /health raporteaza `loaded`, nu doar un 200 (un 200
      // {loaded:false} in timpul incarcarii nu e ready)
      readyBody: (body) => isPlainObject(body) && body['loaded'] === true,
      logFile: join(this.deps.enginesDir, 'logs', 'basalt.log'),
      signal: rec.controller.signal,
      onLog: (line) => {
        this.logTo(rec.taskId, line)
        this.emit(rec.taskId, rec.kind, 'start', { logLine: line })
      },
    })
    await this.registerEndpoint({ id: 'purr:basalt', kind: 'openai', baseUrl: engine.baseUrl, label: 'purr Basalt', apiKey }, alias)
    return { message: `basalt is running at ${engine.baseUrl}` }
  }

  /* ---------- vllm (§0.6, §5, row 20) ---------- */

  private async startVllm(rec: TaskRecord, modelId?: string): Promise<Partial<SetupProgress>> {
    if (this.runner.busy('vllm')) {
      throw new Error('vllm is already started by purr; stop it first')
    }
    if (!modelId) {
      throw new Error('vLLM needs a model to start; give a Hugging Face repository id (owner/name)')
    }
    if (!REPO_PATTERN.test(modelId)) {
      throw new Error(`Invalid Hugging Face repository id '${modelId}'; expected owner/name`)
    }
    const platform = (await this.hardware()).platform
    const vllmBinary = this.deps.vllmBinary ?? resolveVllmBinary(this.deps.enginesDir, platform)
    if (!existsSync(vllmBinary)) {
      throw new Error('vLLM is not installed; install it first (setup:install vllm)')
    }
    const port = await (this.deps.findPort ?? findFreePort)({ startPort: 8090 })
    const apiKey = this.deps.apiKey ? this.deps.apiKey() : generateApiKey()
    const cmd = this.deps.buildCommand
      ? this.deps.buildCommand('vllm', { binary: vllmBinary, port, apiKey, model: modelId })
      : vllmServeCommand(vllmBinary, { model: modelId, port, apiKey })
    this.emit(rec.taskId, rec.kind, 'start', { message: `Starting vLLM on 127.0.0.1:${port}` })
    const engine = await this.runner.start({
      engine: 'vllm',
      binary: cmd.binary,
      args: cmd.args,
      ...(cmd.env ? { env: cmd.env } : {}),
      port,
      readyUrl: `http://127.0.0.1:${port}/v1/models`,
      // /v1/models poate fi guardat de cheie; trimitem Bearer ca readiness sa
      // raspunda 200 si daca serverul cere cheia (robust in ambele cazuri)
      readyHeaders: { Authorization: `Bearer ${apiKey}` },
      logFile: join(this.deps.enginesDir, 'logs', 'vllm.log'),
      signal: rec.controller.signal,
      onLog: (line) => {
        this.logTo(rec.taskId, line)
        this.emit(rec.taskId, rec.kind, 'start', { logLine: line })
      },
    })
    const modelName = await this.openaiModelId(engine.baseUrl, modelId)
    await this.registerEndpoint({ id: 'purr:vllm', kind: 'openai', baseUrl: engine.baseUrl, label: 'purr vLLM', apiKey }, modelName)
    return { message: `vLLM is running at ${engine.baseUrl}` }
  }

  private ollamaModelName(modelId: string): string | null {
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    const model = catalog.find((m) => m.id === modelId)
    if (!model) return null
    return model.source.kind === 'ollama' ? model.source.tag : model.label
  }

  /* ---------- stop / remove (§2.2) ---------- */

  /** §5: stop = omoara copilul pornit de purr (numai acela); altfel false. */
  async stop(engine: EngineId): Promise<boolean> {
    if (!ENGINE_IDS.includes(engine)) throw new Error(`Invalid setup stop payload: unknown engine '${String(engine)}'`)
    if (engine === 'strata') return this.stopStrata()
    return this.runner.stop(engine)
  }

  /**
   * §5 / row 20: un Strata e oprit cu `strata launch --stop`, si DOAR daca purr
   * l-a pornit el (R04). Un Strata pe care purr nu l-a pornit e folosit ca atare
   * si nu e oprit niciodata. Copilul de launch (daca inca trage) se omorta si el.
   */
  private async stopStrata(): Promise<boolean> {
    if (!this.strataLaunchedByPurr) return false
    this.strataLaunchedByPurr = false
    const child = this.strataLaunchChild
    this.strataLaunchChild = null
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    // `strata launch --stop` pentru serverul detached (productie); cel mai bun efort
    const statuses = await this.engineStatuses().catch(() => [] as EngineStatus[])
    const binary = statuses.find((s) => s.id === 'strata')?.binary
    if (binary) {
      const cmd = this.deps.buildCommand
        ? this.deps.buildCommand('strata', { binary, port: this.strataPort(), stop: true })
        : strataStopCommand(binary)
      await this.runStrataStop(cmd)
    }
    return true
  }

  /**
   * Ruleaza `strata launch --stop` si il asteapta (cel mult strataStopTimeoutMs);
   * unul care nu iese e omorat. Un esec al --stop nu il face pe purr sa esueze,
   * dar copilul nu e niciodata lasat in urma ne-urmarit.
   */
  private runStrataStop(cmd: { binary: string; args: string[]; env?: Record<string, string> }): Promise<void> {
    return new Promise((resolve) => {
      let stopChild: ChildProcess
      try {
        stopChild = spawn(cmd.binary, cmd.args, {
          env: { ...process.env, ...(cmd.env ?? {}) },
          stdio: 'ignore',
          windowsHide: true,
        })
      } catch {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        if (stopChild.exitCode === null && stopChild.signalCode === null) stopChild.kill('SIGKILL')
      }, this.deps.strataStopTimeoutMs ?? STRATA_STOP_TIMEOUT_MS)
      const finish = (): void => {
        clearTimeout(timer)
        resolve()
      }
      stopChild.once('error', finish)
      stopChild.once('exit', finish)
    })
  }

  async remove(payload: RemovePayload): Promise<boolean> {
    if (payload.engine !== undefined) {
      const engine = payload.engine
      if (!ENGINE_IDS.includes(engine)) throw new Error(`Invalid setup remove payload: unknown engine '${String(engine)}'`)
      // §8: "Engine already installed system-wide: used as is; purr never
      // updates or removes a system install" -> doar ce a instalat purr
      await this.stop(engine)
      const statuses = await this.engineStatuses()
      const status = statuses.find((s) => s.id === engine)
      if (status?.installed !== 'purr') return false
      const dir = join(this.deps.enginesDir, engine)
      await rm(dir, { recursive: true, force: true })
      return true
    }
    const modelId = payload.modelId
    if (!modelId) throw new Error('Invalid setup remove payload')
    // Row 21: un id `hf:<repo>/<fisier.gguf>` sterge fisierul din modelsDir
    // (cat si .part-ul si sidecar-ul lui); restul caii e ignorat.
    const customId = HF_FILE_ID.exec(modelId)
    if (customId) {
      const filePath = customId[2]
      if (!FILE_PATTERN.test(filePath) || filePath.split('/').includes('..') || !/\.gguf$/i.test(filePath)) {
        return false
      }
      const file = join(this.deps.modelsDir(), basename(filePath))
      if (!existsSync(file)) return false
      await rm(file, { force: true })
      await rm(`${file}.part`, { force: true })
      await rm(`${file}.purr.json`, { force: true })
      return true
    }
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    const model = catalog.find((m) => m.id === modelId)
    if (!model) throw new Error(`Unknown model id '${modelId}'`)
    // un model Ollama traieste in depozitul partajat Ollama (decizia 1.2):
    // purr nu il sterge; celelalte surse sunt fisiere in modelsDir, ale purr
    if (model.source.kind !== 'hf') return false
    const base = basename(model.source.file)
    const file = join(this.deps.modelsDir(), base)
    if (!existsSync(file)) return false
    await rm(file, { force: true })
    await rm(`${file}.part`, { force: true })
    return true
  }

  /**
   * Row 21 (§7 managerul de motoare si modele): modelele cunoscute de purr -
   * intrarile de catalog (downloaded: fisierul GGUF e in modelsDir, pentru
   * Ollama un best-effort /api/tags al unui server pornit) + fisierele GGUF
   * custom din modelsDir. Id-ul unui fisier custom e `hf:<repo>/<fisier>`
   * cand sidecar-ul il cunoaste si `hf:local/<fisier>` cand nu; start/remove
   * il accepta in ambele forme.
   */
  async listModels(): Promise<LocalModelInfo[]> {
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    const modelsDir = this.deps.modelsDir()
    let ollamaTags: string[] = []
    try {
      const res = await fetch(`${this.ollamaBase()}/api/tags`, { signal: AbortSignal.timeout(1500) })
      if (res.ok) {
        const data = (await res.json()) as { models?: unknown }
        if (Array.isArray(data.models)) {
          ollamaTags = data.models
            .map((m) => (isPlainObject(m) && typeof m['name'] === 'string' ? m['name'] : ''))
            .filter((n) => n)
        }
      }
    } catch {
      /* un server Ollama pornit nu e obligatoriu pentru listare */
    }
    const out: LocalModelInfo[] = []
    for (const m of catalog) {
      let downloaded = false
      if (m.source.kind === 'hf') {
        downloaded = existsSync(join(modelsDir, basename(m.source.file)))
      } else if (m.source.kind === 'ollama') {
        downloaded = ollamaTags.includes(m.source.tag)
      }
      out.push({ id: m.id, engine: m.engine, label: m.label, sizeBytes: m.sizeBytes, downloaded, custom: false })
    }
    let entries: string[] = []
    try {
      entries = readdirSync(modelsDir).filter((f) => f.toLowerCase().endsWith('.gguf'))
    } catch {
      /* modelsDir inexistent: niciun model custom */
    }
    // a catalog GGUF already listed above is not listed a second time as a
    // custom hf:local/<file> entry
    const catalogFiles = new Set(
      catalog.filter((m) => m.source.kind === 'hf').map((m) => basename((m.source as { file: string }).file)),
    )
    for (const f of entries.sort()) {
      if (catalogFiles.has(f)) continue
      const repo = readSidecarRepo(modelsDir, f)
      let sizeBytes = 0
      try {
        sizeBytes = statSync(join(modelsDir, f)).size
      } catch {
        /* fisier disparut intre readdir si stat */
      }
      out.push({
        id: `hf:${repo ?? 'local'}/${f}`,
        engine: 'llamacpp',
        label: f,
        sizeBytes,
        downloaded: true,
        custom: true,
      })
    }
    return out
  }
}

/* ================= unelte ================= */

/** Portul unui baseUrl e tinut de ceva? (connect TCP, 1s timeout) */
export async function tcpPortInUse(baseUrl: string): Promise<boolean> {
  const { connect } = await import('node:net')
  let u: URL
  try {
    u = new URL(baseUrl)
  } catch {
    return false
  }
  const port = Number(u.port) || (u.protocol === 'http:' ? 80 : 443)
  return new Promise((resolve) => {
    const sock = connect({ host: u.hostname === 'localhost' ? '127.0.0.1' : u.hostname, port })
    const done = (v: boolean): void => {
      sock.destroy()
      resolve(v)
    }
    sock.setTimeout(1000, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

/* ================= exemplarul aplicatiei ================= */

let manager: SetupManager | null = null

export function initSetupManager(deps: SetupManagerDeps): SetupManager {
  manager = new SetupManager(deps)
  return manager
}

export function getSetupManager(): SetupManager | null {
  return manager
}

/** Doar pentru teste: reseteaza exemplarul (nu se apeleaza in aplicatie). */
export function resetSetupManager(): void {
  manager?.stopEnginesNow()
  manager = null
}
