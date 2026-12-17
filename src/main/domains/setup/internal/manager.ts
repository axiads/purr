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
import { basename, dirname, join } from 'node:path'
import type { EngineLiveStats } from '../../../../shared/contracts/types'
import type { ApplyOptimizeResult, CatalogModel, EngineId, EngineStatus, HardwareReport, EngineTuningPreview, LocalModelInfo, ModelSource, OptimizeReport, SetupProbeResult, SetupProgress } from '../../../../shared/contracts/setup'
import type { Settings } from '../../../../shared/settings'
import { MAX_MODEL_CONFIGS, isValidContextWindow, modelKey } from '../../../../shared/modelConfig'
import { applyProbePortOverride, probePortsFromEnv } from '../../../../shared/testProbePorts'
import { ENGINE_IDS, defaultProbePort, defaultProbeStrataSignal, detectEngines, isExecutableFile, resolveInstalledBinary } from './engines'
import { probeHardware } from './hardware'
import { loadCatalog } from './catalog'
import { isBasaltSupported, isVllmSupported, unsupportedReasonFor } from './recommend'
import { resolveVllmBinary } from './uv'
import { OLLAMA_DARWIN_MESSAGE, downloadHfModel, installBasalt, installLlamacpp, installOllama, installStrata, installVllm, listOllamaModels, pullOllamaModel, resolveHfFileSha } from './installers'
import { RM_RETRY } from '../../../lib/fsRetry'
import { ENGINE_QUIT_GRACE_MS, EngineRunner, OLLAMA_DEFAULT_PORT, killAfterGrace, basaltServeCommand, buildBasaltConfig, findFreePort, generateApiKey, llamacppServerCommand, ollamaServeCommand, strataLaunchCommand, strataPythonEnv, strataServeCommand, strataStopCommand, streamLogs, vllmServeCommand, waitUntilReady, type EngineRunEvent } from './runner'
import { OLLAMA_TAG_PATTERN, type DownloadPayload, FILE_PATTERN, HF_FILE_ID, REPO_PATTERN, type RemovePayload, type ResolvedDownload, isPlainObject, parseStartPayload, readSidecarRepo, resolveDownloadTarget } from './managerPayloads'
import { ProgressThrottler } from './progressThrottler'
import { engineLineFields } from './engineProgress'
import { applyOptimizeFor, buildOptimizeReport, tunedLaunchFor, type TunedLaunchSettings } from './optimize'
import { isLoopbackUrl } from './engineSettings'
import type { ManagedEngine } from '../../../../shared/engineBoot'
import { explainEngineFailure, failureText } from '../../../../shared/engineFailure'
import { unapprovedModelsDirMessage } from './modelsDir'
import { normalizeTuningOverrides, tuneBasalt, tuneLlamaCpp, tuneOllama, tuneStrata, tuningPreviewFor } from './tuning'
import { saveTuningOverrides, tuningOverridesFor } from './tuningStore'
import { type WarmUpOptions, warmUpSpeed } from './warmup'
import { ENGINE_CHECK_TIMEOUT_MS, adoptEngineBinary, catalogIdForServed, ollamaTagKey, pickedEnginePaths, recordOllamaPull, recordStrataInstall, strataInstalledByPurr, strataServedId, type CheckResult } from './installed'
import { readBasaltOffload, readStrataOffload } from './offload'
import { clearServedRecord, defaultStrataCmdline, readServedRecord, servedRecordIsOurs, stopServedStrataServe, strataBaseUrl, writeServedRecord, type StrataIdentityDeps, type StrataServedRecord } from './strataServedRecord'
import { killTree } from '../../../lib/osCommand'
import { readStrataRunConfig, runStrataInspect, runStrataModelsList, strataDeletePlan, strataRunConfigWithOverrides, type StrataComponent, strataSiblingBinaries, type StrataInventory, type StrataInventoryModel } from './strataInventory'
export { parseCancelPayload, parseDownloadPayload, parseEnginePayload, parseRemovePayload, parseStartPayload, parseStopPayload, parseTuningPayload, parseTuningSetPayload, resolveDownloadTarget } from './managerPayloads'
export type { DownloadPayload, InstallPayload, RemovePayload, ResolvedDownload, StartPayload, TuningPayload, TuningSetPayload } from './managerPayloads'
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
/** row 69: where the macOS Ollama step sends the user (docs.ollama.com/macos: download the app) */
const OLLAMA_DOWNLOAD_URL = 'https://ollama.com/download'
/** row 69: lines kept per engine for the main window's Show log */
const ENGINE_LOG_LINES = 200
/**
 * `strata launch --stop` e un copil al lui purr ca oricare altul: stop() il
 * asteapta, iar unul care nu iese in acest timp e omorat, niciodata lasat in
 * urma ne-urmarit (review row 20: un --stop ne-asteptat si unref-uit a ramas
 * orfan dupa fiecare rulare a testelor).
 */
const STRATA_STOP_TIMEOUT_MS = 60 * 1000
/** row 87 item 1: how long a cross-session Stop of a served.json record waits
    for the `strata serve` port to close before the SIGKILL */
const STRATA_KILL_WAIT_MS = 30 * 1000

/** row 86 (review): an inventory answer or failure is reused this long at
 *  most, so a model set up later, or a one-off timeout, shows within a minute
 *  of the next refresh */
export const STRATA_INVENTORY_TTL_MS = 60 * 1000

/** row 86: the platform label for the process running purr. listModels has no
 *  hardware report to read the platform from (detection uses
 *  hardware.platform); the two agree on the machine purr runs on. */
function currentPlatform(): 'linux' | 'win32' | 'darwin' {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

/**
 * Row 70 (partea 3): note adaugate mesajului de done: notea de reincercare
 * (lansarea tensionata a esuat, s-a reincecat o data cu safe defaults) si
 * viteza masurata de warm-up. Motivul e trunchiat ca linia sa ramana
 * lizibila in randul de task.
 */
function doneNotes(retryNote: string | null, speed: string): string {
  let note = ''
  if (retryNote) {
    const reason = retryNote.length > 120 ? `${retryNote.slice(0, 117)}...` : retryNote
    note += ` · retried once with safe defaults after the tuned launch failed (${reason})`
  }
  return `${note}${speed}`
}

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
  /** row 76: what Apply launches with (default: row 70's tuned settings
   *  via tunedLaunchFor, with the saved overrides); the tests stub it */
  tuningFor?: (engine: EngineId, hardware: HardwareReport, modelId: string | null) => TunedLaunchSettings | undefined
  /** row 76: the restart behind 'Apply' (default: stop + start, the existing
   *  path with visible progress); the tests record it */
  restartEngine?: (engine: EngineId, modelId: string | null) => Promise<ApplyOptimizeResult>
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
  /** row 70 (partea 3): warm-up-ul dupa pornire; default warmUpSpeed (teste: stub) */
  warmUp?: (opts: WarmUpOptions) => Promise<number | null>
  /** row 69: how often the macOS Ollama step looks for the user's install; default 3 s */
  ollamaInstallPollMs?: number
  /** row 82: STRATA_DATA_DIR / STRATA_BIN_DIR / XDG_DATA_HOME for the Strata
   *  location rule; default process.env (none of it when homeDir is injected) */
  detectEnv?: Record<string, string | undefined>
  /** row 82: the timeout of a picked binary's version check; default 15 s */
  engineCheckTimeoutMs?: number
  /** row 86: the timeout of `<strata> models list --installed`; default 15 s
   *  (ENGINE_CHECK_TIMEOUT_MS, like the other engine checks) */
  strataInventoryTimeoutMs?: number
  /** how long an inventory answer (or failure) is reused; default 60 s */
  strataInventoryTtlMs?: number
  /** row 87 item 1: is a pid still alive; default: process.kill(pid, 0) */
  strataPidAlive?: (pid: number) => boolean
  /** row 87 item 1: the command line of a pid (the identity check); default:
   *  /proc/<pid>/cmdline on Linux, `ps -o args= -p` on macOS, null on Windows */
  strataCmdline?: (pid: number) => string | null
  /** row 87 item 1: the port answers GET /health with "service": "strata";
   *  default: probeStrataSignal ?? defaultProbeStrataSignal */
  strataHealthIsStrata?: (baseUrl: string) => Promise<boolean>
  /** row 87 item 1: ends the serve record's process; default: killTree(pid,
   *  signal, { group: false }) from lib/osCommand */
  strataKillTree?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => boolean
  /** row 87 item 1: how long a cross-session Stop waits for the serve port
   *  to close before the SIGKILL; default 30 s */
  strataKillWaitMs?: number
  /** row 87 item 1: the platform the record checks run for;
   *  default: process.platform */
  strataPlatform?: () => string
  /** row 87 item 1: how a launch record is stopped (`strata launch --stop`);
   *  default: the manager's runStrataStop */
  strataStopRunner?: (cmd: { binary: string; args: string[]; env?: Record<string, string> }) => Promise<boolean>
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
  /** row 82: the model each child purr started serves (llama.cpp, Basalt,
   *  vLLM), so the models list can mark it Running */
  private readonly loadedModel = new Map<EngineId, string>()
  /** row 86: the Strata on-disk inventory, cached per binary path with the
   *  mtime and time it was read at; an answer or a failure (null) is reused
   *  for STRATA_INVENTORY_TTL_MS, never asked on every refresh */
  private readonly strataInventoryCache = new Map<string, { mtimeMs: number; at: number; inventory: StrataInventory | null }>()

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

  /** Row 69: an engine's output line goes to the Log and, when it carries a
      figure or a known stage (engineProgress.ts), to the step's bar. */
  private engineLine(rec: TaskRecord, phase: SetupProgress['phase'], line: string, fallbackStage?: string): void {
    this.logTo(rec.taskId, line)
    if (rec.engine) this.pushEngineLog(rec.engine, line)
    const fields = engineLineFields(line)
    if (!fields.stage && fallbackStage) fields.stage = fallbackStage
    this.emit(rec.taskId, rec.kind, phase, { logLine: line, ...fields })
  }

  /** Row 69 (server controls): the last ENGINE_LOG_LINES output lines of each
      engine purr started, across its starts (a marker line opens each), for
      the main window's Show log. */
  private readonly engineLogs = new Map<EngineId, string[]>()

  private pushEngineLog(engine: EngineId, line: string): void {
    let list = this.engineLogs.get(engine)
    if (!list) {
      list = []
      this.engineLogs.set(engine, list)
    }
    list.push(line)
    if (list.length > ENGINE_LOG_LINES) list.splice(0, list.length - ENGINE_LOG_LINES)
  }

  /** setup:engine-log -> the engine's last output lines (newest last). */
  engineLog(engine: EngineId): string[] {
    return [...(this.engineLogs.get(engine) ?? [])]
  }

  /** Row 69 (part 4): the last stage of a start, in plain words. */
  private connecting(rec: TaskRecord): void {
    this.emit(rec.taskId, rec.kind, rec.kind === 'download-model' ? 'download' : 'start', { stage: 'Connecting purr', indeterminate: true })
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
      // row 82: the binaries the user picked, the Strata installers'
      // documented data/bin dirs and whether purr's own Strata install ran
      pickedPaths: pickedEnginePaths(this.deps.enginesDir),
      env: this.detectEnv(),
      strataByPurr: strataInstalledByPurr(this.deps.enginesDir),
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
    // row 87 item 1: a Strata an EARLIER purr session started (the
    // served.json record) marks strata startedByPurr while the record is
    // still that process, so the Stop button offers the cross-session stop
    if (strata && this.strataLaunchedByPurr !== true && !this.runner.get('strata')) {
      const rec = readServedRecord(this.deps.enginesDir)
      if (rec) {
        if (await servedRecordIsOurs(rec, this.strataIdentityDeps())) strata.startedByPurr = true
        // owner 2026-12-17 (row 87 item 1, the launch-pid answer): when no
        // Strata answers the recorded port any more, the record is stale -
        // delete it here, so a Strata the user starts later on the same port
        // is never taken for purr's (the stop path deletes it the same way)
        else if (!(await this.strataIdentityDeps().healthIsStrata(strataBaseUrl(rec.port)).catch(() => false))) {
          clearServedRecord(this.deps.enginesDir)
        }
      }
    }
    // row 86: once a Strata binary is known, the install_dirs[] of its
    // inventory are other Strata installs; each <dir>/bin/strata that is an
    // executable file counts as found, so a second install never needs
    // picking by hand. Detection reads the inventory the manager already
    // holds - listModels is the refresh that runs the command, detection
    // never spawns it (a start path must not wait on an inventory answer).
    // purr never reads ~/.config/strata/settings.json (its 'installs' field
    // is undocumented and stale) and never scans the disk.
    if (strata) {
      const binary = this.strataBinaryWithSiblings(hardware.platform)
      if (binary) {
        if (strata.installed === 'none') {
          // found through an install this manager already knows: not picked
          // by the user, not purr's installer - a plain system install
          strata.installed = 'system'
          strata.binary = binary
        } else if (strata.binary && !isExecutableFile(strata.binary, hardware.platform)) {
          strata.binary = binary
        }
      }
    }
    return statuses
  }

  /** row 86: the Strata lookup the binary resolution reads (the same rules
   *  detection uses: purr's install, the picked path, PATH, the documented
   *  locations). */
  private strataLookup(platform: 'linux' | 'win32' | 'darwin') {
    return {
      platform,
      enginesDir: this.deps.enginesDir,
      ...(this.deps.pathEnv !== undefined ? { pathEnv: this.deps.pathEnv } : {}),
      ...(this.deps.localAppData !== undefined ? { localAppData: this.deps.localAppData } : {}),
      homeDir: this.deps.homeDir ?? homedir(),
      pickedPaths: pickedEnginePaths(this.deps.enginesDir),
      env: this.detectEnv(),
    }
  }

  /** row 86: the Strata binary to ask for an inventory. Detection's answer
   *  first; when nothing is found there (or its binary is gone), an install
   *  whose inventory this manager already holds contributes its executable
   *  <dir>/bin/strata siblings, so a second install never needs picking by
   *  hand. Null when no binary is known: the inventory command is never run
   *  without one. */
  private strataBinaryWithSiblings(platform: 'linux' | 'win32' | 'darwin'): string | null {
    const found = resolveInstalledBinary('strata', this.strataLookup(platform))
    if (found.binary && isExecutableFile(found.binary, platform)) return found.binary
    for (const entry of this.strataInventoryCache.values()) {
      if (!entry.inventory) continue
      const sibling = strataSiblingBinaries(entry.inventory, platform).find((b) => isExecutableFile(b, platform))
      if (sibling) return sibling
    }
    return found.binary ?? null
  }

  /** row 86: the on-disk inventory of a Strata binary (`<strata> models list
   *  --installed --output json`, read-only, no engine launch), cached per
   *  binary path and its mtime and refreshed on the manager's existing
   *  refreshes (probe, listModels), never polled. A non-zero exit, a timeout,
   *  bad JSON, ok false or an unknown schema_version is no inventory: one
   *  quiet note in the engine log, never an error dialog. A binary that is
   *  gone falls back to the last inventory cached for its path (the files it
   *  named may still be there). */
  private async strataInventory(binary: string | null): Promise<StrataInventory | null> {
    if (!binary) return null
    let mtimeMs: number | null = null
    try {
      mtimeMs = statSync(binary).mtimeMs
    } catch {
      mtimeMs = null
    }
    const hit = this.strataInventoryCache.get(binary)
    if (mtimeMs === null) return hit?.inventory ?? null
    // a model set up after the last read (the binary does not change) and a
    // one-off timeout must not stick until purr restarts: an answer, or a
    // failure, is reused for STRATA_INVENTORY_TTL_MS at most
    const now = Date.now()
    if (hit && hit.mtimeMs === mtimeMs && now - hit.at < (this.deps.strataInventoryTtlMs ?? STRATA_INVENTORY_TTL_MS)) return hit.inventory
    const inventory = await runStrataModelsList(binary, this.deps.strataInventoryTimeoutMs ?? ENGINE_CHECK_TIMEOUT_MS)
    this.strataInventoryCache.set(binary, { mtimeMs, at: Date.now(), inventory })
    if (!inventory) {
      this.pushEngineLog('strata', "Strata: 'strata models list --installed' did not answer; on-disk models are not listed for now.")
    }
    return inventory
  }

  /** owner 2026-12-17: a model's run config values plus the user's changes */
  private runConfigView(im: StrataInventoryModel) {
    const rc = readStrataRunConfig(im.sourceConfig)
    if (!rc) return null
    const overrides = tuningOverridesFor(this.deps.enginesDir, 'strata', `strata:${im.id}`)
    return Object.keys(overrides).length ? { ...rc, overrides } : rc
  }

  /** row 82: the environment the Strata location rule reads. The tests
   *  (homeDir injected) never see the real machine's variables. */
  private detectEnv(): Record<string, string | undefined> {
    if (this.deps.detectEnv) return this.deps.detectEnv
    if (this.deps.homeDir !== undefined) return { XDG_DATA_HOME: this.deps.xdgDataHome }
    return {
      STRATA_DATA_DIR: process.env['STRATA_DATA_DIR'],
      STRATA_BIN_DIR: process.env['STRATA_BIN_DIR'],
      XDG_DATA_HOME: this.deps.xdgDataHome ?? process.env['XDG_DATA_HOME'],
    }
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
    managed?: ManagedEngine,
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
      // row 69: an engine purr itself started is remembered, so the next
      // launch starts it again instead of opening the wizard
      ...(managed ? { managedEngine: managed } : {}),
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
        // row 69 (macOS Ollama): purr does not automate the dmg (R10), so the
        // step waits for the user's own install and moves on by itself; a
        // system Ollama found (also on Retry) completes the step at once
        if (engineInput === 'ollama' && hardware.platform === 'darwin') {
          const found = await this.waitForSystemOllama(rec, hardware, signal)
          this.logTo(rec.taskId, `found ${found}`)
          this.emit(rec.taskId, kind, 'done', { message: `Ollama found at ${found}` })
          return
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
        // row 82 part 5: the Strata installer puts the CLI in Strata's own
        // standard location (detected as 'system'); purr remembers it ran it
        if (engineInput === 'strata') recordStrataInstall(this.deps.enginesDir)
        this.logTo(rec.taskId, `installed ${result.binary}`)
        this.emit(rec.taskId, kind, 'done', { message: `${engineInput} ${result.version} installed` })
      } catch (e) {
        this.failTask(rec, kind, e)
      }
    })()
    return { taskId: rec.taskId }
  }

  /** Row 69: polls the engine detection (PATH and the documented
      /Applications/Ollama.app location) until the user installed Ollama;
      cancellable, no time limit (the user is the one acting). */
  private async waitForSystemOllama(rec: TaskRecord, hardware: HardwareReport, signal: AbortSignal): Promise<string> {
    const pollMs = this.deps.ollamaInstallPollMs ?? 3000
    let announced = false
    // row 85 (F10): ONE abort listener for the whole wait (the wait can last
    // hours; one listener per 3 s poll piled up on the signal)
    let wake: () => void = () => undefined
    const onAbort = (): void => wake()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      for (;;) {
        if (signal.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
        const ollama = (await this.detectWithRunner(hardware)).find((x) => x.id === 'ollama')
        if (ollama && ollama.installed !== 'none' && ollama.binary) return ollama.binary
        if (!announced) {
          announced = true
          this.emit(rec.taskId, rec.kind, 'install', {
            message: OLLAMA_DARWIN_MESSAGE,
            stage: 'Waiting for Ollama: install it from ollama.com; this step goes on by itself when it is installed',
            indeterminate: true,
            waitingForUser: true,
            openUrl: OLLAMA_DOWNLOAD_URL,
          })
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) { resolve(); return }
          const t = setTimeout(resolve, pollMs)
          wake = () => { clearTimeout(t); resolve() }
        })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private failTask(rec: TaskRecord, kind: SetupProgress['kind'], e: unknown): void {
    if ((e as Error)?.name === 'AbortError' || rec.controller.signal.aborted) {
      this.emit(rec.taskId, kind, 'cancelled', { message: 'Cancelled' })
      return
    }
    const message = (e as Error)?.message ?? String(e)
    // row 69 (server controls, part 2): a failed start says why in plain
    // words and what to do, read from the error and the engine's last lines
    const why = rec.engine ? explainEngineFailure(message, this.engineLog(rec.engine)) : null
    if (rec.engine) this.pushEngineLog(rec.engine, `[X] ${message}`)
    this.emit(rec.taskId, kind, 'error', { message, ...(why ? { reason: failureText(why) } : {}) })
  }

  /* ---------- download (§5) ---------- */

  download(payload: DownloadPayload): SetupTaskResult {
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    const target = resolveDownloadTarget(payload, catalog)
    const rec = this.newTask('download-model')
    // row 69: a Strata download is its launch; its output is the engine's log
    if (target.source.kind === 'strata') rec.engine = 'strata'
    const kind = rec.kind
    const signal = rec.controller.signal
    void (async () => {
      this.emit(rec.taskId, kind, 'queued')
      try {
        if (target.source.kind === 'ollama') {
          await this.pullTask(rec, target.source, signal)
          // review row 70: in planul Ollama modelul vine DUPA start (pull prin
          // server), deci warm-up-ul de la start nu avea model; viteza se
          // masoara aici, doar pe un Ollama pornit de purr
          const running = this.runner.get('ollama')
          if (running && !signal.aborted) {
            const speed = await this.warmUpNote('ollama', running.baseUrl, undefined, target.source.tag)
            if (speed) {
              this.emit(rec.taskId, kind, 'done', { message: `${target.label} downloaded${speed}` })
              return
            }
          }
        } else if (target.source.kind === 'strata') {
          // row 20: download-ul unui model Strata ruleaza launch-ul si lasa
          // serverul pregatit + inregistrat (aceeasi cale ca start, §5)
          const started = await this.ensureStrataRunning(rec, target.source.family, target.source.model, target.label, target.fromCatalog ? payload.modelId ?? null : null)
          // review row 70: nota de warm-up / reincercare a lansarii ajunge in
          // mesajul de done (starea Ready o citeste de acolo)
          const notes = /( · .*)$/.exec(started.message ?? '')?.[1] ?? ''
          this.emit(rec.taskId, kind, 'done', { message: `${target.label} downloaded${notes}` })
          return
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
      // row 82: an Ollama tag purr pulled is purr's to remove later
      recordOllamaPull(this.deps.enginesDir, source.tag, true)
    } catch (e) {
      if ((e as Error)?.name === 'AbortError' || signal.aborted) {
        // §8: "User cancels an Ollama pull -> request aborted; the manager
        // shows the partial state from /api/tags" (row: pick-ul randului)
        try {
          // row 85 (F09): a wedged server must not keep the task 'running'
          const names = await listOllamaModels(base, AbortSignal.timeout(3000))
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
    this.pushEngineLog(engineInput, `--- purr starts ${engineInput} (${new Date().toISOString()}) ---`)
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
            ? await this.startOllama(rec, parsed.modelId, hardware)
            : engineInput === 'llamacpp'
              ? await this.startLlamacpp(rec, parsed.modelId, hardware)
              : engineInput === 'strata'
                ? await this.startStrata(rec, parsed.modelId, hardware)
                : engineInput === 'basalt'
                  ? await this.startBasalt(rec, parsed.modelId, hardware)
                  : await this.startVllm(rec, parsed.modelId, hardware)
        this.emit(rec.taskId, kind, 'done', result)
      } catch (e) {
        this.failTask(rec, kind, e)
      }
    })()
    return { taskId: rec.taskId }
  }

  private async startOllama(rec: TaskRecord, modelId: string | undefined, hardware: HardwareReport): Promise<Partial<SetupProgress>> {
    if (this.runner.busy('ollama')) {
      // row 82: 'Use' on an installed model while purr's Ollama runs
      // switches the connection to that model; nothing restarts
      const run = this.runner.get('ollama')
      const name = modelId ? this.ollamaModelName(modelId) : null
      if (run && !run.stopping && name) {
        this.connecting(rec)
        await this.registerEndpoint({ id: 'purr:ollama', kind: 'ollama', baseUrl: run.baseUrl, label: 'purr Ollama' }, name, { engine: 'ollama', modelId: modelId ?? null })
        return { message: `Using ${name} on the Ollama server purr started` }
      }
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
      this.connecting(rec)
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
    const binary = status.binary
    // row 69 (part 7): the port the readiness check and the endpoint use
    // (ollamaBase, which honours the hidden test-mode port map); before, the
    // child was always told 11434 while purr waited on the mapped port
    const port = this.deps.ollamaPort ?? (Number(new URL(this.ollamaBase()).port) || OLLAMA_DEFAULT_PORT)
    // Row 70 (partea 1): tuning pentru masina + modelul ales; env vars
    // documentate in Ollama (faq.md:60-65, :402, :404-424), emise in
    // ollamaServeCommand (engineCommands.ts). Fara tuning (CPU, fara model)
    // comanda nu difera de safe defaults, deci nu e nimic de re-incercat.
    const overrides = tuningOverridesFor(this.deps.enginesDir, 'ollama', modelId ?? null)
    const tuning = tuneOllama(hardware, this.catalogModelFor(modelId), overrides)
    const tuned = tuning.contextLength !== undefined || tuning.flashAttention !== undefined || tuning.kvCacheType !== undefined
    const buildCmd = (useTuned: boolean): { binary: string; args: string[]; env?: Record<string, string> } =>
      this.deps.buildCommand
        ? this.deps.buildCommand('ollama', { binary, port })
        : ollamaServeCommand(binary, port, useTuned
          ? { contextLength: tuning.contextLength, flashAttention: tuning.flashAttention, kvCacheType: tuning.kvCacheType }
          : undefined)
    this.emit(rec.taskId, rec.kind, 'start', { message: `Starting Ollama on 127.0.0.1:${port}`, stage: 'Starting the server', indeterminate: true })
    const { result: engine, retryNote } = await this.launchWithTuningFallback(rec, tuned, async (useTuned) => {
      const cmd = buildCmd(useTuned)
      return this.runner.start({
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
          this.engineLine(rec, 'start', line)
        },
      })
    }, 'Ollama')
    this.connecting(rec)
    await this.registerEndpoint(
      { id: 'purr:ollama', kind: 'ollama', baseUrl: engine.baseUrl, label: 'purr Ollama' },
      modelId ? this.ollamaModelName(modelId) : null,
      { engine: 'ollama', modelId: modelId ?? null },
    )
    // Review row 70: purr trimite num_ctx la fiecare cerere Ollama (row 56),
    // deci contextul tunat ajunge in chat doar ca override-ul per model
    const warmModel = this.ollamaWarmUpModel(modelId)
    if (retryNote === null && warmModel && tuning.contextBound && tuning.contextLength !== undefined) {
      await this.applyOllamaContext(engine.baseUrl, warmModel, tuning.contextLength, overrides['contextLength'] !== undefined)
    }
    // Row 70 (partea 3): o cerere scurta de incalzire; viteza masurata apare
    // in starea de succes. O incalzire care esueze nu esueaza startul.
    const speed = await this.warmUpNote('ollama', engine.baseUrl, undefined, warmModel)
    return { message: `Ollama is running at ${engine.baseUrl}${doneNotes(retryNote, speed)}` }
  }

  private async startLlamacpp(rec: TaskRecord, modelId: string | undefined, hardware: HardwareReport): Promise<Partial<SetupProgress>> {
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
    let catalogModel: CatalogModel | null = null
    const customId = HF_FILE_ID.exec(modelId)
    if (customId) {
      const filePath = customId[2]
      if (!FILE_PATTERN.test(filePath) || filePath.split('/').includes('..') || !/\.gguf$/i.test(filePath)) {
        throw new Error(`Unknown model id '${modelId}' for llama.cpp`)
      }
      sourceFile = filePath
      // Row 70: intrarea de catalog cu acelasi basename (cand exista)
      // participationeaza la tuning (context, speculatie)
      catalogModel = catalog.find(
        (m) => m.engine === 'llamacpp' && m.source.kind === 'hf' && basename(m.source.file) === basename(filePath),
      ) ?? null
    } else {
      const model = catalog.find((m) => m.id === modelId)
      if (!model || model.engine !== 'llamacpp' || model.source.kind !== 'hf') {
        throw new Error(`Unknown model id '${modelId}' for llama.cpp`)
      }
      sourceFile = model.source.file
      catalogModel = model
    }
    const statuses = await this.engineStatuses()
    const status = statuses.find((s) => s.id === 'llamacpp')
    if (!status || !status.binary || status.installed === 'none') {
      throw new Error('llama.cpp is not installed; install it first (setup:install llamacpp)')
    }
    const binary = status.binary
    const modelPath = join(this.deps.modelsDir(), basename(sourceFile))
    if (!existsSync(modelPath)) {
      throw new Error(`The model ${basename(sourceFile)} is not downloaded yet; download it first (setup:download ${modelId})`)
    }
    const port = await (this.deps.findPort ?? findFreePort)({ startPort: 8090 })
    const apiKey = this.deps.apiKey ? this.deps.apiKey() : generateApiKey()
    // numele modelului: id-ul din /v1/models (--alias) si Settings.defaultModel
    const modelName = basename(sourceFile).replace(/\.gguf$/i, '')
    // Row 70 (partea 1): tuning pentru masina + model (flag-urile verificate
    // in tools/server/README.md, citate in engineCommands.ts). Thread-urile
    // CPU doar la override; safe defaults (re-incercarea) = comanda row 19.
    const overrides = tuningOverridesFor(this.deps.enginesDir, 'llamacpp', modelId)
    const tuning = tuneLlamaCpp(hardware, catalogModel, overrides)
    const tuned = Object.keys(overrides).length > 0 || tuning.ngl !== undefined || tuning.flashAttn !== undefined || tuning.specType !== undefined
    const safeContext = catalogModel?.context ?? 0
    const buildCmd = (useTuned: boolean): { binary: string; args: string[]; env?: Record<string, string> } =>
      this.deps.buildCommand
        ? this.deps.buildCommand('llamacpp', { binary, port, modelPath, context: useTuned ? tuning.context : safeContext, apiKey, alias: modelName })
        : llamacppServerCommand(binary, {
          modelPath,
          port,
          context: useTuned ? tuning.context : safeContext,
          apiKey,
          alias: modelName,
          ...(useTuned
            ? {
              tuning: {
                ...(tuning.ngl !== undefined ? { ngl: tuning.ngl } : {}),
                ...(tuning.flashAttn !== undefined ? { flashAttn: tuning.flashAttn } : {}),
                ...(tuning.specType !== undefined ? { specType: tuning.specType } : {}),
                ...(tuning.threads !== undefined ? { threads: tuning.threads } : {}),
              },
            }
            : {}),
        })
    this.emit(rec.taskId, rec.kind, 'start', { message: `Starting llama-server on 127.0.0.1:${port}`, stage: 'Starting the server', indeterminate: true })
    const { result: engine, retryNote } = await this.launchWithTuningFallback(rec, tuned, async (useTuned) => {
      const cmd = buildCmd(useTuned)
      return this.runner.start({
        engine: 'llamacpp',
        binary: cmd.binary,
        args: cmd.args,
        ...(cmd.env ? { env: cmd.env } : {}),
        port,
        readyUrl: `http://127.0.0.1:${port}/health`,
        logFile: join(this.deps.enginesDir, 'logs', 'llamacpp.log'),
        signal: rec.controller.signal,
        onLog: (line) => {
          // row 69: the first output means the server process is up and is
          // loading the model (the stage until it answers)
          this.engineLine(rec, 'start', line, 'Loading the model into memory')
        },
      })
    }, 'llama.cpp')
    // §5: endpoint manual in Settings.endpoints, apiKey inclus (§1.7);
    // sonda existenta de provideri il vede la urmatoarea probe (endpoints manuale)
    this.connecting(rec)
    await this.registerEndpoint(
      { id: 'purr:llamacpp', kind: 'openai', baseUrl: engine.baseUrl, label: 'purr llama.cpp', apiKey },
      modelName,
      { engine: 'llamacpp', modelId },
    )
    this.loadedModel.set('llamacpp', modelId)
    const speed = await this.warmUpNote('llamacpp', engine.baseUrl, apiKey, modelName)
    return { message: `llama-server is running at ${engine.baseUrl}${doneNotes(retryNote, speed)}` }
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

  private async startStrata(rec: TaskRecord, modelId: string | undefined, hardware: HardwareReport): Promise<Partial<SetupProgress>> {
    // owner 2026-12-17: a model Strata already set up (its on-disk
    // inventory, row 86) starts by its own run config
    if (modelId && modelId.startsWith('strata:')) {
      const id = modelId.slice('strata:'.length)
      const inventory = await this.strataInventory(this.strataBinaryWithSiblings(currentPlatform()))
      const im = inventory?.models.find((x) => x.id === id)
      if (!im || !im.sourceConfig) throw new Error(`Strata has no installed model '${id}' (strata models list --installed does not name it)`)
      if (im.componentStatus !== 'present') {
        throw new Error(`Strata reports ${id} incomplete${im.missing.length ? `: missing ${im.missing.join(', ')}` : ''}`)
      }
      return this.ensureStrataRunning(rec, null, null, id, modelId, hardware, im)
    }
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
    return this.ensureStrataRunning(rec, family, model, fallback, modelId ?? null, hardware)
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
    catalogId: string | null = null,
    hardware?: HardwareReport,
    installed: StrataInventoryModel | null = null,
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
      this.connecting(rec)
      await this.registerEndpoint({ id: 'purr:strata', kind: 'openai', baseUrl: base, label: 'purr Strata' }, modelName)
      return { message: `Using the Strata server already running at ${base}` }
    }
    if (!installed && (!family || !model)) {
      throw new Error('strata needs a model to launch; choose one (setup:start strata <modelId>)')
    }
    if (this.strataLaunching) {
      throw new Error('strata is already being launched by purr; wait for it')
    }
    // row 85 (F05): check and set with no await in between; a second start
    // that arrives during engineStatuses below is refused, never a second
    // untracked `strata launch`
    this.strataLaunching = true
    try {
      const statuses = await this.engineStatuses()
      const status = statuses.find((s) => s.id === 'strata')
      if (!status || !status.binary || status.installed === 'none') {
        throw new Error('strata is not installed; install it first (setup:install strata)')
      }
      const port = this.strataPort()
      if (installed) {
        // owner 2026-12-17: the install that set the model up serves it
        // (its run config names that install's engine components)
        const own = join(installed.installDir, 'bin', currentPlatform() === 'win32' ? 'strata.exe' : 'strata')
        const binary = installed.installDir && isExecutableFile(own, currentPlatform()) ? own : status.binary
        // owner 2026-12-17: the user's changes go into purr's own copy of the
        // run config; Strata's file is never edited
        const config = strataRunConfigWithOverrides(
          installed.sourceConfig,
          tuningOverridesFor(this.deps.enginesDir, 'strata', `strata:${installed.id}`),
          join(this.deps.enginesDir, 'strata', 'run-configs'),
          installed.id,
        )
        const cmd = this.deps.buildCommand
          ? this.deps.buildCommand('strata', { binary, port, configPath: config })
          : strataServeCommand(binary, { config, port })
        this.emit(rec.taskId, rec.kind, logPhase, { message: `Starting Strata with ${installed.id}`, stage: 'Starting Strata', indeterminate: true })
        // `strata serve` stays in the foreground: purr's runner owns it like
        // llama-server - output to a log file (no pipe that kills it after
        // purr quits), the whole process tree on Stop, a crash noticed
        await this.runner.start({
          engine: 'strata',
          binary: cmd.binary,
          args: cmd.args,
          ...(cmd.env ? { env: cmd.env } : {}),
          port,
          readyUrl: `${base}/v1/models`,
          timeoutMs: STRATA_LAUNCH_TIMEOUT_MS,
          logFile: join(this.deps.enginesDir, 'logs', 'strata.log'),
          signal: rec.controller.signal,
          onLog: (line) => this.engineLine(rec, logPhase, line, 'Loading the model into memory'),
        })
        this.strataLaunchedByPurr = true
        // row 87 item 1: record the Strata purr started (kind 'serve': the
        // runner's child IS the server), so a later purr session can Stop it
        const servePid = this.runner.get('strata')?.child.pid
        if (typeof servePid === 'number' && servePid > 0) {
          writeServedRecord(this.deps.enginesDir, {
            kind: 'serve',
            pid: servePid,
            port,
            config,
            binary: cmd.binary,
            startedAt: new Date().toISOString(),
          })
        }
        const modelName = await this.openaiModelId(base, fallbackModel)
        this.connecting(rec)
        await this.registerEndpoint({ id: 'purr:strata', kind: 'openai', baseUrl: base, label: 'purr Strata' }, modelName, { engine: 'strata', modelId: catalogId })
        const speed = await this.warmUpNote('strata', base, undefined, modelName)
        return { message: `Strata is running at ${base}${doneNotes(null, speed)}` }
      }
      if (!family || !model) throw new Error('strata needs a model to launch')
      // Row 70 (partea 1): tuning pentru masina + model (flag-urile din
      // TERMINAL_LAUNCH.md, citate in engineCommands.ts). MTP (--set spec=N)
      // doar cand documentatia familiei o cere (Qwen); Inkling-2-Mini si
      // Hy4-Flash si pastreaza drafter-ele documentate (MODELS.md:350, :284).
      const hw = hardware ?? (await this.hardware())
      const overrides = tuningOverridesFor(this.deps.enginesDir, 'strata', catalogId)
      const tuning = tuneStrata(hw, family, this.catalogModelFor(catalogId), overrides)
      const tuned =
        tuning.spec !== undefined || tuning.context !== undefined || tuning.kv !== undefined ||
        tuning.drafting !== undefined || tuning.mtp !== undefined || Object.keys(overrides).length > 0
      const buildCmd = (useTuned: boolean): { binary: string; args: string[]; env?: Record<string, string> } =>
        this.deps.buildCommand
          ? this.deps.buildCommand('strata', { binary: status.binary as string, port, family, model })
          : strataLaunchCommand(status.binary as string, {
            family,
            model,
            ...(useTuned
              ? {
                tuning: {
                  ...(tuning.spec !== undefined ? { spec: tuning.spec } : {}),
                  ...(tuning.context !== undefined ? { context: tuning.context } : {}),
                  ...(tuning.kv !== undefined ? { kv: tuning.kv } : {}),
                  ...(tuning.drafting !== undefined ? { drafting: tuning.drafting } : {}),
                  ...(tuning.mtp !== undefined ? { mtp: tuning.mtp } : {}),
                },
              }
              : {}),
          })
      this.emit(rec.taskId, rec.kind, logPhase, { message: `Launching Strata ${family}/${model}`, stage: 'Starting Strata', indeterminate: true })
      const { retryNote } = await this.launchWithTuningFallback(rec, tuned, async (useTuned) => {
        await this.launchStrataProcess(rec, buildCmd(useTuned), base, logPhase)
      }, 'Strata')
      this.strataLaunchedByPurr = true
      // row 87 item 1: record the Strata purr launched (kind 'launch'; the
      // CLI child exits by design once the server is ready, so the record's
      // proof later is the health check, not the pid - QUESTIONS.md)
      const launchPid = this.strataLaunchChild?.pid
      if (typeof launchPid === 'number' && launchPid > 0) {
        writeServedRecord(this.deps.enginesDir, {
          kind: 'launch',
          pid: launchPid,
          port,
          config: null,
          binary: status.binary ?? null,
          startedAt: new Date().toISOString(),
        })
      }
      const modelName = await this.openaiModelId(base, fallbackModel)
      this.connecting(rec)
      await this.registerEndpoint({ id: 'purr:strata', kind: 'openai', baseUrl: base, label: 'purr Strata' }, modelName, { engine: 'strata', modelId: catalogId })
      const speed = await this.warmUpNote('strata', base, undefined, modelName)
      return { message: `Strata is running at ${base}${doneNotes(retryNote, speed)}` }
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
      this.engineLine(rec, logPhase, line)
    })
    // row 69: the readiness poll stops with the launch (a failed launch left
    // it polling the port for up to 30 minutes)
    const readyCtl = new AbortController()
    const stopReady = () => readyCtl.abort()
    rec.controller.signal.addEventListener('abort', stopReady, { once: true })
    try {
      await Promise.race([
        waitUntilReady(`${base}/v1/models`, { signal: readyCtl.signal, timeoutMs: STRATA_LAUNCH_TIMEOUT_MS }),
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
    } finally {
      readyCtl.abort()
      rec.controller.signal.removeEventListener('abort', stopReady)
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

  private async startBasalt(rec: TaskRecord, modelId: string | undefined, hardware: HardwareReport): Promise<Partial<SetupProgress>> {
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
    const binary = status.binary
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
    // Row 70 (partea 1): setarile recomandate de docs-ul Basalt (kv per model
    // din index.md:142, max-context din contextul tensionat); citate in
    // tuning.ts. Safe defaults (re-incercarea) = default-urile documentate.
    const overrides = tuningOverridesFor(this.deps.enginesDir, 'basalt', modelId)
    const tuning = tuneBasalt(hardware, model, overrides)
    const tuned =
      Object.keys(overrides).length > 0 || tuning.kv !== 'fp16' || tuning.maxContext !== model.context || tuning.gpu !== 0
    const writeConfig = (useTuned: boolean): void => {
      const config = buildBasaltConfig({
        modelPath,
        configDir: runDir,
        alias,
        port,
        maxContext: useTuned ? tuning.maxContext : model.context,
        kv: useTuned ? tuning.kv : 'fp16',
        gpu: useTuned ? tuning.gpu : 0,
      })
      writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
    }
    writeFileSync(keyFilePath, `${apiKey}\n`, { mode: 0o600 })
    chmodSync(keyFilePath, 0o600)
    const buildCmd = (useTuned: boolean): { binary: string; args: string[]; env?: Record<string, string> } =>
      this.deps.buildCommand
        ? this.deps.buildCommand('basalt', { binary, port, configPath, keyFilePath })
        : basaltServeCommand(binary, { configPath, keyFilePath })
    this.emit(rec.taskId, rec.kind, 'start', { message: `Starting basalt on 127.0.0.1:${port}`, stage: 'Starting the server', indeterminate: true })
    const { result: engine, retryNote } = await this.launchWithTuningFallback(rec, tuned, async (useTuned) => {
      writeConfig(useTuned)
      const cmd = buildCmd(useTuned)
      return this.runner.start({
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
          // row 69: the first output means the server process is up and is
          // loading the model (the stage until it answers)
          this.engineLine(rec, 'start', line, 'Loading the model into memory')
        },
      })
    }, 'basalt')
    this.connecting(rec)
    await this.registerEndpoint({ id: 'purr:basalt', kind: 'openai', baseUrl: engine.baseUrl, label: 'purr Basalt', apiKey }, alias, { engine: 'basalt', modelId })
    this.loadedModel.set('basalt', modelId)
    const speed = await this.warmUpNote('basalt', engine.baseUrl, apiKey, alias)
    return { message: `basalt is running at ${engine.baseUrl}${doneNotes(retryNote, speed)}` }
  }

  /* ---------- vllm (§0.6, §5, row 20) ---------- */

  private async startVllm(rec: TaskRecord, modelId: string | undefined, hardware: HardwareReport): Promise<Partial<SetupProgress>> {
    if (this.runner.busy('vllm')) {
      throw new Error('vllm is already started by purr; stop it first')
    }
    if (!modelId) {
      throw new Error('vLLM needs a model to start; give a Hugging Face repository id (owner/name)')
    }
    if (!REPO_PATTERN.test(modelId)) {
      throw new Error(`Invalid Hugging Face repository id '${modelId}'; expected owner/name`)
    }
    const platform = hardware.platform
    // row 82: the vllm the user picked ('Use an existing install...') when
    // purr's own venv has none
    const ownVllm = this.deps.vllmBinary ?? resolveVllmBinary(this.deps.enginesDir, platform)
    const vllmBinary = existsSync(ownVllm) ? ownVllm : (pickedEnginePaths(this.deps.enginesDir).vllm ?? ownVllm)
    if (!existsSync(vllmBinary)) {
      throw new Error('vLLM is not installed; install it first (setup:install vllm)')
    }
    const port = await (this.deps.findPort ?? findFreePort)({ startPort: 8090 })
    const apiKey = this.deps.apiKey ? this.deps.apiKey() : generateApiKey()
    const cmd = this.deps.buildCommand
      ? this.deps.buildCommand('vllm', { binary: vllmBinary, port, apiKey, model: modelId })
      : vllmServeCommand(vllmBinary, { model: modelId, port, apiKey })
    this.emit(rec.taskId, rec.kind, 'start', { message: `Starting vLLM on 127.0.0.1:${port}`, stage: 'Starting the server', indeterminate: true })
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
        // row 69: the first output means the server process is up and is
        // loading the model (the stage until it answers)
        this.engineLine(rec, 'start', line, 'Loading the model into memory')
      },
    })
    const modelName = await this.openaiModelId(engine.baseUrl, modelId)
    this.connecting(rec)
    await this.registerEndpoint({ id: 'purr:vllm', kind: 'openai', baseUrl: engine.baseUrl, label: 'purr vLLM', apiKey }, modelName, { engine: 'vllm', modelId })
    // Row 70 (partea 3): vLLM nu se tuneaza (repository-ul e al utilizatorului,
    // §0.6), dar warm-up-ul cu viteza masurata se aplica si aici
    const speed = await this.warmUpNote('vllm', engine.baseUrl, apiKey, modelName)
    return { message: `vLLM is running at ${engine.baseUrl}${speed}` }
  }

  /* ---------- row 70: tuning preview + overrides (partea 2) ---------- */

  /**
   * Row 70 (partea 2): setup:tuning -> linia simple + campurile panoului
   * 'Advanced' pentru un motor (+ model), cu overrides-urile tinute in
   * <enginesDir>/tuning.json aplicate.
   */
  async tuningPreview(engineInput: EngineId, modelId?: string): Promise<EngineTuningPreview> {
    if (!ENGINE_IDS.includes(engineInput)) {
      throw new Error(`Invalid setup tuning payload: unknown engine '${String(engineInput)}'`)
    }
    const hardware = await this.hardware()
    const model = modelId ? this.catalogModelFor(modelId) : null
    const overrides = tuningOverridesFor(this.deps.enginesDir, engineInput, modelId ?? null)
    const preview = tuningPreviewFor(engineInput, hardware, model, overrides)
    // owner 2026-12-17: the preview names the model it was asked for, also one
    // outside the catalog (a custom GGUF): the engine card's inline launch
    // settings match on it
    return modelId ? { ...preview, modelId } : preview
  }

  /**
   * Row 70 (partea 2): setup:tuning:set -> tine minte overrides-urile per
   * motor + model (<enginesDir>/tuning.json); null = uita. Cheile/valorile
   * invalide sunt eliminate (normalizeTuningOverrides), niciodata pastrate.
   */
  async setTuningOverrides(
    engineInput: EngineId,
    modelId: string,
    overrides: Record<string, unknown> | null,
  ): Promise<EngineTuningPreview> {
    if (!ENGINE_IDS.includes(engineInput)) {
      throw new Error(`Invalid setup tuning payload: unknown engine '${String(engineInput)}'`)
    }
    if (typeof modelId !== 'string' || !modelId.trim() || modelId.length > 200) {
      throw new Error('Invalid setup tuning payload: modelId must be a non-empty string')
    }
    const id = modelId.trim()
    const model = this.catalogModelFor(id)
    const normalized = overrides === null ? null : normalizeTuningOverrides(engineInput, overrides, model)
    saveTuningOverrides(this.deps.enginesDir, engineInput, id, normalized)
    return this.tuningPreview(engineInput, id)
  }

  /**
   * Review row 70 (Ollama num_ctx): contextul tunat devine contextWindow-ul
   * per model (shared/modelConfig.ts, row 56 part 8), pe care providerul
   * Ollama il trimite ca num_ctx, plafonat la cerere de maximul din
   * /api/show. Cheile: conexiunea purr ('purr:ollama') si candidatul auto
   * ('auto-ollama', acelasi server cand portul e cel implicit). O valoare pusa
   * de utilizator in Connections nu e niciodata suprascrisa de tuning-ul
   * automat; doar o alegere explicita din Advanced (explicit=true) o inlocuieste.
   */
  private async applyOllamaContext(baseUrl: string, modelName: string, contextWindow: number, explicit: boolean): Promise<void> {
    if (!isValidContextWindow(contextWindow)) return
    const defaultPort = Number(new URL(baseUrl).port) === OLLAMA_DEFAULT_PORT
    const settings = this.deps.getSettings()
    const configs = [...settings.modelConfigs]
    let changed = false
    for (const providerId of defaultPort ? ['purr:ollama', 'auto-ollama'] : ['purr:ollama']) {
      const key = modelKey(providerId, modelName)
      const i = configs.findIndex((c) => c.key === key)
      if (i >= 0) {
        if (configs[i].contextWindow !== undefined && !explicit) continue
        if (configs[i].contextWindow === contextWindow) continue
        configs[i] = { ...configs[i], contextWindow }
      } else {
        if (configs.length >= MAX_MODEL_CONFIGS) continue
        configs.push({ key, contextWindow })
      }
      changed = true
    }
    if (changed) await this.deps.setSettings({ ...settings, modelConfigs: configs })
  }

  private catalogModelFor(modelId: string | null | undefined): CatalogModel | null {
    if (!modelId) return null
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    return catalog.find((m) => m.id === modelId) ?? null
  }

  /**
   * Row 70 (partea 3): modelul Ollama de incalzit: tag-ul din catalog, sau
   * id-ul insusi cand e un tag (download-uri custom); null = fara warm-up.
   */
  private ollamaWarmUpModel(modelId: string | undefined): string | null {
    if (!modelId) return null
    const named = this.ollamaModelName(modelId)
    if (named) return named
    return OLLAMA_TAG_PATTERN.test(modelId) ? modelId : null
  }

  /**
   * Row 70 (partea 3): ' · warm-up N tok/s' pentru mesajul de done; '' cand
   * viteza nu poate fi masurata (fara model, eroare, timeout). Nu arunca.
   */
  private async warmUpNote(engine: EngineId, baseUrl: string, apiKey: string | undefined, model: string | null): Promise<string> {
    if (!model) return ''
    const speed = await (this.deps.warmUp ?? warmUpSpeed)({
      baseUrl,
      kind: engine === 'ollama' ? 'ollama' : 'openai',
      model,
      ...(apiKey ? { apiKey } : {}),
    })
    return speed !== null ? ` · warm-up ${speed} tok/s` : ''
  }

  /**
   * Row 70 (partea 3): daca lansarea tensionata esueza (ex. out of memory),
   * reincearca O DATA cu safe defaults si spune asta. Se reincearca doar
   * esecuri din faza de lansare: validarea dinainte de lansare (model
   * nedescarcat, hardware nesuportat) se arunca inainte ca tuningul sa se
   * aplice, o anulare nu se reincearca niciodata, iar un port tinut de alt
   * proces e raportat, nu reincecat (reincercarea ar intalni tot portul).
   */
  private async launchWithTuningFallback<T>(
    rec: TaskRecord,
    tuned: boolean,
    startWith: (useTuned: boolean) => Promise<T>,
    label: string,
  ): Promise<{ result: T; retryNote: string | null }> {
    try {
      return { result: await startWith(true), retryNote: null }
    } catch (e) {
      const reason = (e as Error)?.message ?? String(e)
      if (!tuned || (e as Error)?.name === 'AbortError' || rec.controller.signal.aborted || /already used by another/i.test(reason)) {
        throw e
      }
      this.logTo(rec.taskId, `${label}: tuned launch failed (${reason}); retrying once with safe defaults`)
      this.emit(rec.taskId, rec.kind, rec.kind === 'download-model' ? 'download' : 'start', { message: `The tuned launch failed; retrying once with safe defaults (${reason})` })
      const result = await startWith(false)
      return { result, retryNote: reason }
    }
  }

  private ollamaModelName(modelId: string): string | null {
    // row 82: an installed tag outside the catalog
    if (modelId.startsWith('ollama:')) {
      const tag = modelId.slice('ollama:'.length)
      return OLLAMA_TAG_PATTERN.test(tag) ? tag : null
    }
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    const model = catalog.find((m) => m.id === modelId)
    if (!model) return null
    return model.source.kind === 'ollama' ? model.source.tag : model.label
  }

  /* ---------- stop / remove (§2.2) ---------- */

  /** Row 76 part 1: the optimize report - the setup detection's engines plus
   *  the external local servers on the documented default ports and the
   *  manual loopback endpoints, each read from its own documented endpoints
   *  (engineSettings.ts cites every one). No new process scanning: the same
   *  port probes the detection already does. */
  async optimizeReport(): Promise<OptimizeReport> {
    const probe = await this.probe()
    const extraBaseUrls = this.deps.getSettings().endpoints
      .map((ep) => ep.baseUrl)
      .filter((u) => isLoopbackUrl(u))
    // row 82: what purr knows of the engines it manages, and what is on disk
    const settings = this.deps.getSettings()
    const managedEngine = settings.managedEngine
    const managedInfo: NonNullable<Parameters<typeof buildOptimizeReport>[0]['managedInfo']> = {}
    for (const id of ['llamacpp', 'basalt', 'vllm'] as EngineId[]) {
      const run = this.runner.get(id)
      if (run && !run.stopping) managedInfo[id] = { catalogId: this.loadedModel.get(id) ?? null }
    }
    if (managedInfo.basalt) {
      managedInfo.basalt.basaltConfigPath = join(this.deps.enginesDir, 'run', 'basalt', 'basalt_config.json')
      // the saved launch settings of the served model: an offload finding's
      // Apply saves them plus its change (offload.ts)
      const id = managedInfo.basalt.catalogId
      if (id) managedInfo.basalt.overrides = tuningOverridesFor(this.deps.enginesDir, 'basalt', id)
    }
    if (managedEngine?.engine === 'strata') {
      const ov = tuningOverridesFor(this.deps.enginesDir, 'strata', managedEngine.modelId)
      managedInfo.strata = { catalogId: managedEngine.modelId, draftingOff: ov['mtp'] === 'off' || ov['drafting'] === 'off', overrides: ov }
    }
    const installedIds = (await this.listModels().catch(() => [] as LocalModelInfo[])).filter((m) => m.downloaded && !m.custom).map((m) => m.id)
    // purr's own connection keys (purr:basalt carries the key purr started
    // Basalt with), matched by address, for the metrics reads
    const apiKeyFor = (baseUrl: string): string | undefined =>
      settings.endpoints.find((ep) => ep.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '') && ep.apiKey)?.apiKey
    return buildOptimizeReport({ engines: probe.engines, hardware: probe.hardware, extraBaseUrls, managedInfo, installedIds, apiKeyFor })
  }

  /** Row 76 part 3: 'Apply' on an engine purr manages. Row 70's tuning
   *  (tunedLaunchFor: hardware + model + saved overrides) says what the
   *  restart launches with; the restart is the existing stop + start path,
   *  which applies it and measures the warm-up, and the progress dialog
   *  shows it. An engine purr does not manage never gets
   *  an Apply here: its step is shown with a copy button instead. */
  async applyOptimize(engineInput: EngineId, modelId?: string): Promise<ApplyOptimizeResult> {
    if (!ENGINE_IDS.includes(engineInput)) {
      throw new Error(`Invalid setup payload: unknown engine '${String(engineInput)}'`)
    }
    const hardware = await this.hardware()
    const statuses = await this.engineStatuses()
    const status = statuses.find((s) => s.id === engineInput)
    const running = status?.running === true
    // the Apply boundary of row 76 (3): only an engine purr manages (it
    // installed or started) gets an Apply; the others get the step
    const managed = !!status && (status.installed === 'purr' || status.startedByPurr === true)
    // row 70: the normal start launches with the tuned settings
    // (tuneOllama / tuneLlamaCpp / tuneStrata / tuneBasalt + the saved
    // overrides) and measures the warm-up speed, so stop + start applies
    // them. Only a server purr started can be restarted: a server someone
    // else started (stop answers false) is left running and untouched.
    const restart: (engine: EngineId, modelId: string | null) => Promise<ApplyOptimizeResult> =
      this.deps.restartEngine ?? ((engine, mid) => this.restartForApply(engine, mid))
    const tuningFor = this.deps.tuningFor ??
      ((engine: EngineId, hw: HardwareReport, mid: string | null) =>
        tunedLaunchFor(engine, hw, this.catalogModelFor(mid), tuningOverridesFor(this.deps.enginesDir, engine, mid)))
    return applyOptimizeFor(engineInput, { hardware, running, managed, tuningFor, restart }, modelId)
  }

  /** Row 70 + row 85 (F32): the Apply restart (stop + the normal start with
      the tuned settings). An engine that needs a model starts with the one
      the caller named, else the one purr knows it serves; with neither, it
      is NOT stopped (the start would fail with "needs a model" and leave it
      down while Apply reported success). */
  private async restartForApply(engine: EngineId, mid: string | null): Promise<ApplyOptimizeResult> {
    const managed = this.deps.getSettings().managedEngine
    const model = mid ?? this.loadedModel.get(engine) ?? (managed && managed.engine === engine ? managed.modelId ?? null : null)
    if (engine !== 'ollama' && !model) {
      return { applied: false, reason: 'purr does not know which model this engine serves, so a restart could not start it again: start it with a model from purr, then Apply' }
    }
    const stopped = await this.stop(engine)
    if (!stopped) {
      return { applied: false, reason: 'purr did not start this server, so it cannot restart it with the tuned settings: stop it, then start it from purr' }
    }
    const task = this.start(engine, model ?? undefined)
    return { applied: true, taskId: task.taskId }
  }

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
    // owner 2026-12-17: a `strata serve` purr's runner owns ends with its
    // whole process tree (no `strata launch --stop`: launch did not start it)
    if (this.runner.get('strata')) {
      this.strataLaunchedByPurr = false
      const stopped = await this.runner.stop('strata')
      // row 87 item 1: a successful stop also clears the cross-session record
      if (stopped) clearServedRecord(this.deps.enginesDir)
      return stopped
    }
    if (this.strataLaunchedByPurr) {
      this.strataLaunchedByPurr = false
      const child = this.strataLaunchChild
      this.strataLaunchChild = null
      if (child && child.exitCode === null && child.signalCode === null) child.kill()
      // `strata launch --stop` pentru serverul detached (productie); cel mai bun efort
      const statuses = await this.engineStatuses().catch(() => [] as EngineStatus[])
      const binary = statuses.find((s) => s.id === 'strata')?.binary
      let stopped = false
      if (binary) {
        const cmd = this.deps.buildCommand
          ? this.deps.buildCommand('strata', { binary, port: this.strataPort(), stop: true })
          : strataStopCommand(binary)
        stopped = await this.runStrataStop(cmd)
      }
      // row 85 (F24): when the stop command failed (or there was no binary to
      // run it) and the server purr started still answers, purr keeps its
      // claim, so a later Stop or quit can try again (R04 still holds: only
      // the server purr launched, never a foreign one, which was never claimed)
      if (!stopped && !this.strataLaunching && !this.strataLaunchedByPurr) {
        const probe = this.deps.probePort ?? defaultProbePort
        if ((await probe(this.strataBase()).catch(() => null)) === 'openai') this.strataLaunchedByPurr = true
      }
      // row 87 item 1: a successful stop also clears the cross-session record
      if (stopped) clearServedRecord(this.deps.enginesDir)
      return true
    }
    // row 87 item 1: a Strata an EARLIER purr session started (the record
    // <enginesDir>/strata/served.json, written on both start paths). No
    // runner entry and the in-session flag off: the record decides, and only
    // when it is still that process (servedRecordIsOurs); a stale or foreign
    // record is deleted and never acted on.
    const rec = readServedRecord(this.deps.enginesDir)
    if (!rec) return false
    return this.stopServedRecord(rec)
  }

  /** The process checks of a served.json record (row 87 item 1); every one
      injectable (SetupManagerDeps), so tests need no real Strata. */
  private strataIdentityDeps(): StrataIdentityDeps {
    return {
      platform: this.deps.strataPlatform ? this.deps.strataPlatform() : process.platform,
      pidAlive: this.deps.strataPidAlive ?? ((pid: number) => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      }),
      cmdline: this.deps.strataCmdline ?? defaultStrataCmdline,
      healthIsStrata: this.deps.strataHealthIsStrata ?? (this.deps.probeStrataSignal ?? defaultProbeStrataSignal),
    }
  }

  /** Row 87 item 1: stops the Strata a served.json record names, after
      servedRecordIsOurs said it is still that process. kind 'serve': SIGTERM
      to the process, wait up to strataKillWaitMs for the port to close, then
      SIGKILL. kind 'launch': `strata launch --stop` as the in-session path
      runs it. The record is removed on a successful stop only; a failed one
      keeps it so a later Stop can try again (the row 85 F24 rule). */
  private async stopServedRecord(rec: StrataServedRecord): Promise<boolean> {
    if (!(await servedRecordIsOurs(rec, this.strataIdentityDeps()))) {
      clearServedRecord(this.deps.enginesDir)
      return false
    }
    if (rec.kind === 'serve') {
      const waitMs = this.deps.strataKillWaitMs ?? STRATA_KILL_WAIT_MS
      const killTreeFn = this.deps.strataKillTree ?? ((pid: number, signal: 'SIGTERM' | 'SIGKILL') => killTree(pid, signal, { group: false }))
      const portOpen = this.deps.portInUse ?? tcpPortInUse
      const stopped = await stopServedStrataServe(rec, { killTree: killTreeFn, portOpen, waitMs })
      if (stopped) clearServedRecord(this.deps.enginesDir)
      return stopped
    }
    const statuses = await this.engineStatuses().catch(() => [] as EngineStatus[])
    const binary = rec.binary ?? statuses.find((s) => s.id === 'strata')?.binary
    if (!binary) return false
    const cmd = this.deps.buildCommand
      ? this.deps.buildCommand('strata', { binary, port: rec.port, stop: true })
      : strataStopCommand(binary)
    const runStop = this.deps.strataStopRunner ?? ((c: { binary: string; args: string[]; env?: Record<string, string> }) => this.runStrataStop(c))
    const stopped = await runStop(cmd)
    if (stopped) clearServedRecord(this.deps.enginesDir)
    return stopped
  }

  /**
   * Ruleaza `strata launch --stop` si il asteapta (cel mult strataStopTimeoutMs);
   * unul care nu iese e omorat. Un esec al --stop nu il face pe purr sa esueze,
   * dar copilul nu e niciodata lasat in urma ne-urmarit.
   */
  private runStrataStop(cmd: { binary: string; args: string[]; env?: Record<string, string> }): Promise<boolean> {
    return new Promise((resolve) => {
      let stopChild: ChildProcess
      try {
        stopChild = spawn(cmd.binary, cmd.args, {
          env: { ...process.env, ...(cmd.env ?? {}) },
          stdio: 'ignore',
          windowsHide: true,
        })
      } catch {
        resolve(false)
        return
      }
      const timer = setTimeout(() => {
        if (stopChild.exitCode === null && stopChild.signalCode === null) stopChild.kill('SIGKILL')
      }, this.deps.strataStopTimeoutMs ?? STRATA_STOP_TIMEOUT_MS)
      const finish = (ok: boolean): void => {
        clearTimeout(timer)
        resolve(ok)
      }
      stopChild.once('error', () => finish(false))
      stopChild.once('exit', (code) => finish(code === 0))
    })
  }

  async remove(payload: RemovePayload): Promise<boolean> {
    const removed = await this.removeInner(payload)
    // owner 2026-12-17: a deleted model is no longer any engine's default
    // (Start would try it again)
    if (removed && payload.modelId) {
      const settings = this.deps.getSettings()
      const defaults = settings.engineDefaultModel ?? {}
      const keys = (Object.keys(defaults) as EngineId[]).filter((k) => defaults[k] === payload.modelId)
      if (keys.length) {
        const next = { ...defaults }
        for (const k of keys) delete next[k]
        await this.deps.setSettings({ ...settings, engineDefaultModel: next })
      }
    }
    return removed
  }

  private async removeInner(payload: RemovePayload): Promise<boolean> {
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
      // row 79 (O4): an antivirus scanning the engine's files holds them a moment
      await rm(dir, { recursive: true, force: true, ...RM_RETRY })
      return true
    }
    const modelId = payload.modelId
    if (!modelId) throw new Error('Invalid setup remove payload')
    // row 82: an Ollama tag outside the catalog (ollama:<tag>) and a Strata
    // pack the server reports (strata:<id>)
    if (modelId.startsWith('ollama:')) {
      const tag = modelId.slice('ollama:'.length)
      if (!OLLAMA_TAG_PATTERN.test(tag)) throw new Error(`Unknown model id '${modelId}'`)
      return this.removeOllamaTag(tag)
    }
    // owner 2026-12-17: every model on disk can be deleted (no longer only
    // what purr put there); the inline confirm shows what goes first
    if (modelId.startsWith('strata:')) return this.removeStrataModel(modelId.slice('strata:'.length))
    // a GGUF someone put in purr's models folder (no sidecar): hf:local/<file>
    if (modelId.startsWith('hf:local/')) {
      const name = modelId.slice('hf:local/'.length)
      if (!name || name.includes('/') || name.includes('\\') || name === '..' || !/\.gguf$/i.test(name) || !FILE_PATTERN.test(name)) return false
      const file = join(this.deps.modelsDir(), name)
      if (!existsSync(file)) return false
      await this.stopIfServing('llamacpp', name)
      await rm(file, { force: true, recursive: true, ...RM_RETRY })
      await rm(`${file}.part`, { force: true, recursive: true, ...RM_RETRY })
      return true
    }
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
      await this.stopIfServing('llamacpp', basename(filePath))
      // recursive turns on Node's retries (EBUSY / EPERM on Windows while an
      // antivirus or a closing engine still holds the file)
      await rm(file, { force: true, recursive: true, ...RM_RETRY })
      await rm(`${file}.part`, { force: true, recursive: true, ...RM_RETRY })
      await rm(`${file}.purr.json`, { force: true, recursive: true, ...RM_RETRY })
      return true
    }
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    const model = catalog.find((m) => m.id === modelId)
    if (!model) throw new Error(`Unknown model id '${modelId}'`)
    // row 82: an Ollama tag purr pulled is deleted through Ollama's own
    // documented DELETE /api/delete; one purr did not pull is never touched.
    // Strata documents no delete command for its packs: no Remove.
    if (model.source.kind === 'ollama') return this.removeOllamaTag(model.source.tag)
    if (model.source.kind === 'strata') {
      // a catalog pack Strata's inventory names (row 86)
      const served = strataServedId(model)
      return served ? this.removeStrataModel(served) : false
    }
    if (model.source.kind !== 'hf') return false
    const base = basename(model.source.file)
    const file = join(this.deps.modelsDir(), base)
    if (!existsSync(file)) return false
    // row 82: the running model's engine is stopped first (the confirmation
    // says so)
    await this.stopIfServing(model.engine, base, model.id)
    // a Basalt pack can be a folder; recursive also turns on the retries
    await rm(file, { force: true, recursive: true, ...RM_RETRY })
    await rm(`${file}.part`, { force: true, recursive: true, ...RM_RETRY })
    return true
  }

  /** owner 2026-12-17: every model's inventory across the Strata installs
   *  the CLI knows (`models list --installed --install-dir` and `models
   *  inspect`, both read-only), keyed '<install>::<id>'. */
  private async strataInspectAll(): Promise<{ all: Map<string, { sourceConfig: string; components: StrataComponent[] }>; binary: string | null; installDirs: string[]; installOf: Map<string, string> }> {
    const binary = this.strataBinaryWithSiblings(currentPlatform())
    const all = new Map<string, { sourceConfig: string; components: StrataComponent[] }>()
    const installOf = new Map<string, string>()
    if (!binary) return { all, binary, installDirs: [], installOf }
    const env = strataPythonEnv(binary)
    const here = await this.strataInventory(binary)
    const installDirs = [...new Set([...(here?.installDirs ?? []), ...(here?.models ?? []).map((m) => m.installDir)].filter(Boolean))]
    for (const dir of installDirs) {
      const inv = await runStrataModelsList(binary, this.deps.strataInventoryTimeoutMs ?? ENGINE_CHECK_TIMEOUT_MS, undefined, dir)
      for (const m of inv?.models ?? []) {
        const key = `${m.installDir || dir}::${m.id}`
        if (all.has(key)) continue
        const insp = await runStrataInspect(binary, m.id, m.installDir || dir, env)
        if (insp) {
          all.set(key, insp)
          if (!installOf.has(m.id) && (m.installDir || dir) === (here?.models.find((x) => x.id === m.id)?.installDir ?? '')) installOf.set(m.id, key)
        }
      }
    }
    return { all, binary, installDirs, installOf }
  }

  /** owner 2026-12-17 (the telemetry panel): the cards' memory, the KV in
   *  use and the newest decode speed of the connection in use, when it is a
   *  Strata or a Basalt (read-only GETs: Strata /v1/telemetry + /metrics,
   *  Basalt /metrics + its Prometheus form); null for any other server. */
  async liveStats(providerId: string): Promise<EngineLiveStats | null> {
    const settings = this.deps.getSettings()
    const ep = settings.endpoints.find((e) => e.id === providerId)
    let base = ep?.baseUrl?.replace(/\/+$/, '') ?? ''
    if (!base && providerId === 'purr:strata') base = this.strataBase()
    if (!base) return null
    const key = ep?.apiKey
    const signal = this.deps.probeStrataSignal ?? defaultProbeStrataSignal
    const isStrata = providerId === 'purr:strata' || (await signal(base).catch(() => false))
    const snap = isStrata
      ? await readStrataOffload(base, key).catch(() => null)
      : await readBasaltOffload(base, key).catch(() => null)
    if (!snap) return null
    if (!isStrata && snap.version === null && snap.vram.totalBytes === null) return null
    return {
      engine: snap.engine,
      vramUsedBytes: snap.vram.usedBytes,
      vramTotalBytes: snap.vram.totalBytes,
      kvUsedTokens: snap.kvUsedTokens,
      kvCapacityTokens: snap.kv.capacityTokens,
      decodeTokS: snap.decodeTokS,
      kvFormat: snap.kvFormat,
      kvResidentTokens: snap.kvResidentTokens,
      contextTokens: snap.context,
      convCacheBytes: snap.convCache.bytes,
      convCacheBudgetMib: snap.convCache.budgetMib,
    }
  }

  /** owner 2026-12-17: what deleting a model frees and what stays. */
  async deletePlan(modelId: string): Promise<{ remove: Array<{ path: string; bytes: number; what: string }>; keep: Array<{ path: string; usedBy: string[] }>; bytes: number; how: string }> {
    const strataId = this.strataIdOf(modelId)
    if (strataId) {
      const { all, installDirs, installOf } = await this.strataInspectAll()
      const key = installOf.get(strataId)
      if (!key) return { remove: [], keep: [], bytes: 0, how: 'Strata does not list this model any more.' }
      const plan = strataDeletePlan(key, all, { home: this.deps.homeDir ?? homedir(), installDirs })
      const keep = plan.keep.map((k) => ({ path: k.path, usedBy: k.usedBy.map((u) => u.replace(/^.*::/, '') + (u.split('::')[0] !== key.split('::')[0] ? ` (${basename(dirname(u.split('::')[0]))})` : '')) }))
      if (plan.refused) return { remove: [], keep, bytes: 0, how: plan.refused }
      return { ...plan, keep, how: 'Strata has no command that deletes a model it set up: purr deletes the files only this model uses, and its run config. Files Strata does not list for the model (an MTP layer, a drafter) stay.' }
    }
    if (modelId.startsWith('ollama:') || (this.catalogModelFor(modelId)?.source.kind === 'ollama')) {
      return { remove: [], keep: [], bytes: 0, how: 'Ollama deletes the model (its layers no other model uses).' }
    }
    return { remove: [], keep: [], bytes: 0, how: 'purr deletes the model file from its models folder.' }
  }

  private strataIdOf(modelId: string): string | null {
    if (modelId.startsWith('strata:')) return modelId.slice('strata:'.length)
    const m = this.catalogModelFor(modelId)
    return m && m.source.kind === 'strata' ? strataServedId(m) : null
  }

  /** owner 2026-12-17: deletes a model Strata set up, by the plan above,
   *  computed again here (never trusted from the renderer). */
  private async removeStrataModel(id: string): Promise<boolean> {
    const { all, installDirs, installOf } = await this.strataInspectAll()
    const key = installOf.get(id)
    if (!key) return false
    const plan = strataDeletePlan(key, all, { home: this.deps.homeDir ?? homedir(), installDirs })
    if (plan.refused || plan.remove.length === 0) return false
    // the model the server serves goes down first
    const served = await this.strataServed().catch(() => null)
    if (served && served.id === id) await this.stop('strata')
    // the model files first, its run config last: a delete stopped half way
    // leaves the model listed, and the error names what is still there
    const left: string[] = []
    for (const r of plan.remove) {
      try {
        await rm(r.path, { recursive: true, force: true, ...RM_RETRY })
      } catch {
        left.push(r.path)
      }
    }
    if (left.length) {
      this.strataInventoryCache.clear()
      throw new Error(`purr could not delete ${left.length === 1 ? 'this file' : 'these files'} (in use, or no permission): ${left.join(', ')}. Stop what uses ${left.length === 1 ? 'it' : 'them'} and delete again.`)
    }
    // purr's own copy of the run config and its saved changes go too
    await rm(join(this.deps.enginesDir, 'strata', 'run-configs', `strata-${id.replace(/[^A-Za-z0-9._-]/g, '_')}.json`), { force: true })
    saveTuningOverrides(this.deps.enginesDir, 'strata', `strata:${id}`, null)
    this.strataInventoryCache.clear()
    return true
  }

  /** row 82: the child purr started that serves this file is stopped first. */
  private async stopIfServing(engine: EngineId, fileBase: string, catalogId?: string): Promise<void> {
    const run = this.runner.get(engine)
    if (!run || run.stopping) return
    const loaded = this.loadedModel.get(engine)
    if (!loaded) return
    if (loaded === catalogId || loaded.endsWith(`/${fileBase}`)) {
      await this.stop(engine)
      this.loadedModel.delete(engine)
    }
  }

  /** The Ollama server purr talks to: the one it started, else one already
   *  answering on the Ollama port; null when none answers. */
  private async ollamaServer(): Promise<string | null> {
    const running = this.runner.get('ollama')
    if (running && !running.stopping) return running.baseUrl
    // the Ollama port (the read itself says whether a server answers there,
    // as the listing always did)
    return this.ollamaBase()
  }

  /** row 82: Ollama's documented delete (docs/api.md 'Delete a Model':
   *  DELETE /api/delete {"model": name}, 200 OK / 404 when it does not
   *  exist), only for a tag purr pulled. A loaded model is unloaded first
   *  (docs/api.md 'Unload a model': an empty request with keep_alive 0). */
  private async removeOllamaTag(tag: string): Promise<boolean> {
    // owner 2026-12-17: any tag Ollama lists, not only the ones purr pulled
    // (Ollama's own documented DELETE /api/delete)
    const base = await this.ollamaServer()
    if (!base) throw new Error('Ollama is not running: start it, then remove the model (Ollama deletes its models through its own server)')
    try {
      await fetch(`${base}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: tag, keep_alive: 0 }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      /* not loaded, or the unload failed: the delete below still runs */
    }
    let res: Response
    try {
      res = await fetch(`${base}/api/delete`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: tag }),
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      throw new Error('Ollama is not running: start it, then remove the model (Ollama deletes its models through its own server)')
    }
    if (res.status === 404) {
      recordOllamaPull(this.deps.enginesDir, tag, false)
      return false
    }
    if (!res.ok) throw new Error(`Ollama refused to delete ${tag} (HTTP ${res.status})`)
    recordOllamaPull(this.deps.enginesDir, tag, false)
    return true
  }

  /** row 82: 'Use an existing install...' - the binary the user picked in
   *  main's file dialog, checked with the engine's documented version/help
   *  command before it is saved. */
  async adoptEngineBinary(engine: EngineId, binary: string): Promise<CheckResult> {
    if (!ENGINE_IDS.includes(engine)) throw new Error(`Invalid setup payload: unknown engine '${String(engine)}'`)
    return adoptEngineBinary(this.deps.enginesDir, engine, binary, this.deps.engineCheckTimeoutMs)
  }

  /** row 82: Ollama's local models (GET /api/tags) and the loaded ones (GET
   *  /api/ps), both documented in docs/api.md; null when no server answers. */
  private async ollamaInventory(): Promise<{ tags: { name: string; size: number }[]; loaded: Set<string> } | null> {
    const base = await this.ollamaServer()
    if (!base) return null
    const get = async (path: string): Promise<Record<string, unknown>[] | null> => {
      try {
        const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(1500) })
        if (!res.ok) return null
        const data = (await res.json()) as { models?: unknown }
        return Array.isArray(data.models) ? data.models.filter(isPlainObject) : null
      } catch {
        return null
      }
    }
    const [tags, ps] = await Promise.all([get('/api/tags'), get('/api/ps')])
    if (!tags) return null
    const name = (m: Record<string, unknown>): string =>
      typeof m['name'] === 'string' ? m['name'] : typeof m['model'] === 'string' ? m['model'] : ''
    return {
      tags: tags.map((m) => ({ name: name(m), size: typeof m['size'] === 'number' ? m['size'] : 0 })).filter((t) => t.name),
      loaded: new Set((ps ?? []).map(name).filter((n) => n).map(ollamaTagKey)),
    }
  }

  /** row 82: the model a Strata server serves - GET /health ("service":
   *  "strata", "loaded") and GET /v1/models, which lists only the loaded
   *  model (Niko1221/Strata docs/DETAILS.md 'Using it'). The key of the
   *  purr Strata connection goes along when one is set (the docs: these
   *  endpoints need the API key when one is configured). */
  async strataServed(): Promise<{ id: string; loaded: boolean; baseUrl: string } | null> {
    const base = this.strataBase()
    // the detection's port probe first (the tests stub it: no real port)
    const probe = this.deps.probePort ?? defaultProbePort
    if ((await probe(base).catch(() => null)) !== 'openai') return null
    const key = this.deps.getSettings().endpoints.find((e) => e.id === 'purr:strata')?.apiKey
    const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {}
    const json = async (path: string): Promise<Record<string, unknown> | null> => {
      try {
        const res = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(1500) })
        if (!res.ok) return null
        const body = (await res.json()) as unknown
        return isPlainObject(body) ? body : null
      } catch {
        return null
      }
    }
    const health = await json('/health')
    if (!health || health['service'] !== 'strata') return null
    const models = await json('/v1/models')
    const first = Array.isArray(models?.['data']) ? (models!['data'] as unknown[]).find(isPlainObject) : undefined
    const id = first && typeof first['id'] === 'string' ? first['id'] : typeof health['model'] === 'string' ? health['model'] : ''
    if (!id) return null
    return { id, loaded: health['loaded'] !== false, baseUrl: base }
  }

  /**
   * Row 21 (§7 managerul de motoare si modele) + row 82: the models that are
   * really there - the catalog entries (a GGUF/.basalt file in modelsDir, an
   * Ollama tag in /api/tags, a Strata pack the server serves or purr
   * launched) marked downloaded, plus what the engines hold outside the
   * catalog (other Ollama tags, another Strata pack, custom GGUF files).
   * running: the engine serves it now. removable: purr put it there (a file
   * it downloaded, a tag it pulled); otherwise removeNote says why not.
   */
  async listModels(): Promise<LocalModelInfo[]> {
    const catalog = this.deps.catalog ? this.deps.catalog() : loadCatalog()
    const modelsDir = this.deps.modelsDir()
    const [ollama, strata] = await Promise.all([this.ollamaInventory(), this.strataServed()])
    // row 86: what the known Strata binary holds on disk while the engine is
    // off (cached per path and mtime; the command never runs when no binary
    // is known)
    const invModels = (await this.strataInventory(this.strataBinaryWithSiblings(currentPlatform())))?.models ?? []
    const managed = this.deps.getSettings().managedEngine
    const ollamaTags = new Map((ollama?.tags ?? []).map((t) => [ollamaTagKey(t.name), t]))
    const strataCatalogId = strata ? catalogIdForServed('strata', strata.id, catalog) : null
    // row 86: the catalog entry each inventory model stands for (null when
    // the catalog does not name it)
    const invCatalogOf = new Map<string, string | null>()
    const invByCatalogId = new Map<string, StrataInventoryModel>()
    for (const im of invModels) {
      const catId = catalogIdForServed('strata', im.id, catalog)
      invCatalogOf.set(im.id, catId)
      if (catId && !invByCatalogId.has(catId)) invByCatalogId.set(catId, im)
    }
    const servingFile = (engine: EngineId, id: string, fileBase: string): boolean => {
      const run = this.runner.get(engine)
      const loaded = this.loadedModel.get(engine)
      return !!run && !run.stopping && !!loaded && (loaded === id || loaded.endsWith(`/${fileBase}`))
    }
    const out: LocalModelInfo[] = []
    for (const m of catalog) {
      let downloaded = false
      let running = false
      let removable = false
      let removeNote: string | undefined
      let fileName: string | undefined
      let sizeBytes = m.sizeBytes
      // row 86: Strata's inventory reports the pack's files incomplete
      let incomplete = false
      let missingComponents: string[] = []
      if (m.source.kind === 'hf') {
        fileName = basename(m.source.file)
        downloaded = existsSync(join(modelsDir, fileName))
        running = downloaded && servingFile(m.engine, m.id, fileName)
        removable = downloaded
      } else if (m.source.kind === 'ollama') {
        fileName = m.source.tag
        const tag = ollamaTags.get(ollamaTagKey(m.source.tag))
        downloaded = !!tag
        if (tag && tag.size > 0) sizeBytes = tag.size
        running = downloaded && !!ollama?.loaded.has(ollamaTagKey(m.source.tag))
        removable = downloaded
      } else {
        fileName = strataServedId(m) ?? m.id
        const served = strataCatalogId === m.id
        const invModel = invByCatalogId.get(m.id)
        // a pack purr launched (managedEngine) is on disk too; row 86: so is
        // one the install's inventory lists
        downloaded = served || (managed?.engine === 'strata' && managed.modelId === m.id) || !!invModel
        running = served && strata?.loaded === true
        removable = !!invModel
        if (invModel && invModel.componentStatus !== 'present') {
          incomplete = true
          missingComponents = invModel.missing
        }
      }
      out.push({
        id: m.id, engine: m.engine, label: m.label, sizeBytes, downloaded, custom: false,
        ...(running ? { running: true } : {}),
        ...(removable ? { removable: true } : {}),
        ...(removeNote ? { removeNote } : {}),
        ...(fileName ? { fileName } : {}),
        ...(incomplete ? { incomplete: true, ...(missingComponents.length ? { missingComponents } : {}) } : {}),
      })
    }
    // the Ollama tags outside the catalog
    const catalogTags = new Set(catalog.flatMap((m) => (m.source.kind === 'ollama' ? [ollamaTagKey(m.source.tag)] : [])))
    for (const t of ollama?.tags ?? []) {
      const key = ollamaTagKey(t.name)
      if (catalogTags.has(key) || !OLLAMA_TAG_PATTERN.test(t.name)) continue
      out.push({
        id: `ollama:${t.name}`, engine: 'ollama', label: t.name, sizeBytes: t.size, downloaded: true, custom: true,
        fileName: t.name,
        ...(ollama?.loaded.has(key) ? { running: true } : {}),
        removable: true,
      })
    }
    // a Strata pack the server serves that the catalog does not name
    if (strata && !strataCatalogId) {
      const invModel = invModels.find((x) => x.id === strata.id)
      const servedRunConfig = invModel ? this.runConfigView(invModel) : null
      out.push({
        id: `strata:${strata.id}`, engine: 'strata', label: strata.id, sizeBytes: 0, downloaded: true, custom: true,
        fileName: strata.id,
        ...(invModel ? { removable: true, installedByStrata: true } : {}),
        ...(servedRunConfig ? { runConfig: servedRunConfig } : {}),
        ...(strata.loaded ? { running: true } : {}),
        ...(invModel && invModel.componentStatus !== 'present'
          ? { incomplete: true, ...(invModel.missing.length ? { missingComponents: invModel.missing } : {}) }
          : {}),
      })
    }
    // row 86: the rest of the install's on-disk inventory - packs the catalog
    // does not name appear as extra rows with the id as their label (the
    // served one is listed above). Remove stays unavailable (the existing
    // STRATA_NOTE); running stays with the server's id only. A pack Strata
    // reports incomplete is flagged so the row shows 'Incomplete' and offers
    // no start.
    const servedNonCatalogId = strata && !strataCatalogId ? strata.id : null
    for (const im of invModels) {
      if (invCatalogOf.get(im.id)) continue
      if (im.id === servedNonCatalogId) continue
      const runConfig = this.runConfigView(im)
      out.push({
        id: `strata:${im.id}`, engine: 'strata', label: im.id, sizeBytes: 0, downloaded: true, custom: true,
        fileName: im.id, removable: true, installedByStrata: true,
        ...(runConfig ? { runConfig } : {}),
        ...(im.componentStatus !== 'present'
          ? { incomplete: true, ...(im.missing.length ? { missingComponents: im.missing } : {}) }
          : {}),
      })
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
      const id = `hf:${repo ?? 'local'}/${f}`
      out.push({
        id,
        engine: 'llamacpp',
        label: f,
        sizeBytes,
        downloaded: true,
        custom: true,
        fileName: f,
        ...(servingFile('llamacpp', id, f) ? { running: true } : {}),
        // row 82: only a file purr downloaded (its sidecar names the repo)
        removable: true,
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
