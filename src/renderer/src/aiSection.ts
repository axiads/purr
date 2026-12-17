/* ============================================================
   Purr - row 83: Settings > AI, 1:1 with the owner's approved
   mockup. One section replaces "Connections" and the
   "Engines & models" manager:
   - no 'Now using' card and no Change model button (owner,
     2026-12-17; the models page opens from '+ Get more models'):
     the engine card says In use / Loading / Did not start, so the
     card only repeated it;
   - On this computer: one card per installed engine (official
     logo, On/Off switch, Optimize, Settings, Log) with that
     engine's installed models (In use / Use with its loading /
     delete with an inline confirm), "+ Get more models", "+ Add an
     engine on this computer"; local servers purr found;
   - Cloud and other computers: the saved connections (status +
     Edit; no In use badge there, owner 2026-12-17), "+ Add a cloud
     provider or another server";
   - the pages: Change model (with the search seam of row 84), Add
     an engine (Recommended, Other options, the install with Step N
     of 3), engine Settings (Simple + Edit as text), Optimize.
   Everything is wired to what main offers (rows 69-82): the setup
   channels, the server controls of the providers domain and the
   connection wizard of settingsView.ts (the Add a provider page).
   ============================================================ */
import type {
  EngineId, EngineStatus, EngineTuningPreview, LocalModelInfo, OptimizeEngineEntry, OptimizeFinding, OptimizeReport,
  Recommendation, SetupProbeResult, SetupProgress, TooLargeOption,
} from '../../shared/contracts/types'
import type { ModelMeta, ProviderInfo } from '../../shared/contracts/providers'
import type { ModelDeletePlan } from '../../shared/contracts/types'
import type { Settings } from '../../shared/settings'
import { autoCoveredBySaved } from '../../shared/settings'
import { engineRowButtons, isExternalEngine, isHfRepoId, EXTERNAL_TITLE, VLLM_START_HINT } from '../../shared/engineRow'
import { formatSpeed, measuredSpeedLine, speedSourceTip } from '../../shared/speedText'
import { providerLogo } from './providerLogos'
import { ENGINE_LABELS, buildWizardPlan, engineHasModels, incompleteTip, modelActions, type PlanStep } from './setupPlan'
import { applyProgress, isTerminalPhase, newStepState, readyModelName, stepDisplay, type StepState } from './setupProgress'
import { setupApi, searchModels, searchScopeText, engineAutostart, type ModelSearchView } from './backendSeams'
import { PRIMARY_KEYS, fieldHelp, fieldTitle } from './engineCommandText'
import {
  engine as eng, selectModel, selectStartedEngine, refreshEngineStatus, ctlStatus, ctlProgress, ctlEngine, measuredSpeed,
  noteMeasuredSpeed, startManaged, stopEngine, restartManaged, foreignStopToast,
} from './domains/providers'
import { on } from './shell'
import { createDropdown } from './dropdown'

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

export interface AiDeps {
  toast(msg: string, icon?: string): void
  getSettings(): Settings
  /** saves a patch through settings:set (the settings view's persist) */
  persist(patch: Partial<Settings>, message: string): Promise<void>
  /** Add a provider (null) or Edit <connection id>: the wizard page */
  openProvider(editId: string | null): void
  /** the settings modal is open (the timers and re-renders stop otherwise) */
  isOpen(): boolean
  /** fills the open model's settings under its row on the engine card
      (settingsView's per-model editor; owner 2026-12-17) */
  renderEngineModels(): void
}

type Page = 'main' | 'models' | 'addEngine' | 'config' | 'optimize'

const TRASH = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>'
const DOTS = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>'
const MANAGED_IDS: EngineId[] = ['ollama', 'llamacpp', 'strata', 'basalt', 'vllm']
/** owner 2026-12-17: the engine card's actions as icons (tooltip + label for
    screen readers): Optimize a gauge, Settings sliders, Log a terminal */
const ICON_OPTIMIZE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 17a9 9 0 1 1 17 0"/><path d="M12 13l4.5-4.5"/><circle cx="12" cy="13" r="1.4"/></svg>'
const ICON_SETTINGS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/></svg>'
const ICON_EDIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>'
const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'
const ICON_START = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z"/></svg>'
const ICON_STOP = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>'
const ICON_RESTART = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>'
const ICON_SEARCH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg>'
const ICON_LOG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 9.5l3 2.5-3 2.5M12.5 15h4"/></svg>'

let deps: AiDeps
let page: Page = 'main'
/** the engine (or external server id) of the Settings / Optimize page */
let pageEngine: string | null = null

/* ---------------- the data main gives (refreshed on open and after tasks) ---------------- */

let probe: SetupProbeResult | null = null
let models: LocalModelInfo[] = []
let recs: Recommendation[] = []
let tooLarge: TooLargeOption[] = []
let optimize: OptimizeReport | null = null
let loading = false
let loadedOnce = false

/* ---------------- UI state ---------------- */

/** the model whose delete asks "Delete ... ? Delete / Keep" inline */
let confirmDelete: string | null = null
/** the engines whose Log box is open, and their last lines */
const logOpen = new Set<EngineId>()
const logLines = new Map<EngineId, string[]>()
let logTimer: number | null = null
let query = ''
let searchResults: ModelSearchView[] | null = null
let searchNote = ''
let searchSeq = 0
let searching = false
/** typing is debounced: one query asks the Hub up to 9 times (row 84) */
let searchTimer: number | null = null
const SEARCH_DEBOUNCE_MS = 450
/** 'Use an existing install...' shows its engine choice */
let existingOpen = false
let tuning: EngineTuningPreview | null = null
let tuningFor = ''
let cfgDraft: Record<string, string> = {}
let removeEngineAsk = false
let tipApplying = false
let vllmModel = ''
let customKind: 'ollama' | 'hf' = 'ollama'
let customTag = ''
let customRepo = ''
let customFile = ''
let hfReplacing = false

/* ---------------- tasks: the install plan, downloads, auto-tune ---------------- */

interface Task {
  taskId: string
  kind: SetupProgress['kind']
  engine: EngineId | null
  label: string
  phase: SetupProgress['phase']
  message: string
  reason: string
  st: StepState
  logs: string[]
  role: 'plan' | 'download' | 'tune' | 'engine'
  /** what the task acts on (a model id, an Ollama tag, a file), for the card */
  ref: string
}

const tasks = new Map<string, Task>()
/** progress that arrived before its invoke answered (claimed on attach) */
const early = new Map<string, SetupProgress[]>()
const listeningTo = new WeakSet<object>()
let ticker: number | null = null

interface InstallRun {
  rec: Recommendation
  plan: PlanStep[]
  index: number
  task: Task | null
  state: 'running' | 'failed' | 'ready' | 'not-ready'
  error: string
  ready: { model: string; engine: string; speed: string | null } | null
}
let install: InstallRun | null = null

interface TuneRun {
  engine: EngineId
  task: Task | null
  before: number | null
  state: 'running' | 'done' | 'failed'
  summary: string
  after: number | null
  reason: string
}
let tune: TuneRun | null = null

/* ============================================================ helpers */

function machine(): string {
  return probe?.hardware.platform === 'darwin' ? 'Mac' : 'PC'
}

function gb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  const v = bytes / 1e9
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} GB`
}

function gbMib(mib: number): string {
  return `${Math.max(1, Math.round(mib / 1024))} GB`
}

function ctxK(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return ''
  if (tokens >= 1000000) return `${Math.round(tokens / 100000) / 10}M`.replace('.0M', 'M')
  return `${Math.round(tokens / 1000)}k`
}

function logoSvg(id: string): string {
  return providerLogo(id) ?? DOTS
}

function logoTile(id: string, cls = ''): string {
  return `<span class="st-logo${cls ? ' ' + cls : ''}" aria-hidden="true" data-logo="${providerLogo(id) ? 'official' : 'glyph'}">${logoSvg(id)}</span>`
}

function isLoopback(url: string): boolean {
  try {
    const h = new URL(url).hostname
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
  } catch {
    return false
  }
}

function hostPort(url: string): string {
  try {
    const u = new URL(url)
    return u.port ? `${u.hostname}:${u.port}` : u.hostname
  } catch {
    return url
  }
}

function engineStatus(id: string): EngineStatus | undefined {
  return probe?.engines.find((e) => e.id === id)
}

function presetLogoId(preset: string | undefined): string | null {
  if (!preset) return null
  if (preset === 'anthropic') return 'cloud-anthropic'
  return `cloud-${preset}`
}

const PRESET_LABELS: Record<string, string> = { openai: 'OpenAI', anthropic: 'Claude', deepseek: 'DeepSeek', openrouter: 'OpenRouter' }

/** The engine a provider is, when purr can tell: a purr-managed id, an
    engine's own address, or a known default port. */
function engineOfProvider(p: { id: string; baseUrl: string; kind?: string }): EngineId | null {
  const m = /^purr:(\w+)$/.exec(p.id)
  if (m && (MANAGED_IDS as string[]).includes(m[1])) return m[1] as EngineId
  const norm = (u: string): string => u.replace(/\/v1\/?$/i, '').replace(/\/+$/, '')
  for (const e of probe?.engines ?? []) {
    if (e.baseUrl && isLoopback(p.baseUrl) && norm(e.baseUrl) === norm(p.baseUrl)) return e.id
  }
  if (p.kind === 'ollama' && isLoopback(p.baseUrl)) return 'ollama'
  return null
}

/** The logo id of a connection: its preset, its engine, a default port or
    a name; the neutral glyph otherwise. */
function providerLogoId(p: { id: string; baseUrl: string; kind?: string; preset?: string; label?: string }): string {
  const preset = presetLogoId(p.preset)
  if (preset) return preset
  const e = engineOfProvider(p)
  if (e) return e
  const port = (() => { try { return new URL(p.baseUrl).port } catch { return '' } })()
  const byPort: Record<string, string> = { '11434': 'ollama', '1234': 'lmstudio', '8091': 'basalt', '8000': 'vllm' }
  if (byPort[port]) return byPort[port]
  const label = (p.label ?? '').toLowerCase()
  for (const k of ['basalt', 'strata', 'ollama', 'lmstudio', 'vllm']) if (label.replace(/\s+/g, '').includes(k)) return k
  if (label.includes('llama')) return 'llamacpp'
  return 'other'
}

function managedEngineId(): EngineId | null {
  return deps.getSettings().managedEngine?.engine ?? null
}

function modelOfEngine(id: EngineId): LocalModelInfo | undefined {
  const s = deps.getSettings()
  const onDisk = models.filter((m) => m.engine === id && m.downloaded)
  const managed = s.managedEngine?.engine === id ? s.managedEngine.modelId : null
  // owner 2026-12-17: the default chosen on the engine's Settings page wins
  const chosen = s.engineDefaultModel?.[id] ?? null
  const startable = onDisk.filter((m) => m.incomplete !== true)
  return startable.find((m) => m.id === chosen) ?? startable.find((m) => m.id === managed) ?? startable.find((m) => m.running) ?? startable[0]
}

/** owner 2026-12-17: the model whose settings (sampling, thinking,
    context) are open under its row on the engine card; null: none */
let modelEditOpen: string | null = null
/** owner 2026-12-17: the saved connections' last status (the card names why
    one does not answer, e.g. 'Key rejected') */
let endpointStatuses: Record<string, { online: boolean; reason: string | null }> = {}
/** owner 2026-12-17: the delete confirm's plan (what goes, what stays) */
let deletePlanFor: { id: string; plan: ModelDeletePlan | null; error: string } | null = null

/** The name an engine serves a model under, which keys its per-model
    settings (purr:<engine>::<name>): Strata the pack id (fileName), Ollama
    the tag, llama.cpp and Basalt the file name without .gguf / .basalt
    (manager.ts: the --alias / the Basalt alias). */
function servedNameOf(engine: EngineId, m: LocalModelInfo): string {
  const running = eng.models.find((x) => x.providerId === `purr:${engine}` && m.running === true)
  if (running) return running.name
  const file = m.fileName ?? m.id
  if (engine === 'llamacpp') return file.replace(/\.gguf$/i, '')
  if (engine === 'basalt') return file.replace(/\.basalt$/i, '')
  return file
}

function labelOfModel(id: string | null): string {
  if (!id) return ''
  return models.find((m) => m.id === id)?.label ?? readyModelName(id)
}

/** The local model the chat uses now (the selected provider is that engine
    and the engine serves this model, or it is the managed one). */
function inUseLocal(m: LocalModelInfo): boolean {
  const pid = eng.selectedProvider
  if (!pid) return false
  const prov = eng.providers.find((p) => p.id === pid)
  const e = prov ? engineOfProvider(prov) : (/^purr:(\w+)$/.exec(pid)?.[1] as EngineId | undefined) ?? null
  if (e !== m.engine) return false
  const sel = (eng.selected ?? '').toLowerCase()
  if (m.running === true) return true
  const managed = deps.getSettings().managedEngine
  if (managed && managed.engine === m.engine && managed.modelId === m.id) return true
  return sel !== '' && (sel === m.id.toLowerCase() || sel === m.label.toLowerCase())
}

function busyStart(): { engine: EngineId; modelId: string | null; pct: number | null; stage: string; startedAt: number; previous: string | null } | null {
  const p = ctlProgress()
  if (!p.engine) return null
  if (p.status !== 'starting' && p.status !== 'loading') return null
  return { engine: p.engine, modelId: p.modelId, pct: p.pct, stage: p.stage, startedAt: p.startedAt, previous: p.previous }
}

function loadText(b: { pct: number | null; stage: string; startedAt: number }): string {
  const secs = b.startedAt ? Math.max(0, Math.round((Date.now() - b.startedAt) / 1000)) : 0
  if ((b.pct !== null && b.pct >= 100) || /warm/i.test(b.stage)) return 'Warming up...'
  if (b.pct === null) return `Loading into memory · ${secs} s`
  return `Loading into memory · ${Math.round(b.pct)}% · ${secs} s`
}

function barHtml(pct: number | null, cls = ''): string {
  return `<span class="st-bar${cls ? ' ' + cls : ''}"><span class="${pct === null ? 'indet' : ''}" style="${pct === null ? '' : `width:${Math.max(0, Math.min(100, pct)).toFixed(1)}%;`}"></span></span>`
}

/* ============================================================ data */

async function loadData(): Promise<void> {
  if (loading) return
  loading = true
  const api = setupApi()
  try {
    const [p, m, r, t] = await Promise.all([
      api.probe(), api.models(), api.recommend().catch(() => [] as Recommendation[]), api.tooLarge().catch(() => [] as TooLargeOption[]),
    ])
    probe = p
    models = m
    recs = r
    tooLarge = t
    loadedOnce = true
    // owner 2026-12-17: why a saved connection does not answer, on its card
    void window.purr.engine.endpointStatus().then((st) => { endpointStatuses = st; render() }).catch(() => undefined)
  } catch {
    /* keep the last data */
  } finally {
    loading = false
  }
  render()
  try {
    optimize = await api.optimize()
  } catch {
    /* keep the last report */
  }
  render()
}

function ensureListening(): void {
  const onProgress = setupApi().onProgress
  if (listeningTo.has(onProgress)) return
  listeningTo.add(onProgress)
  onProgress(onSetupProgress)
}

function onSetupProgress(p: SetupProgress): void {
  const t = tasks.get(p.taskId)
  if (!t) {
    // a progress event can beat the invoke's answer: kept for the attach
    const list = early.get(p.taskId) ?? []
    list.push(p)
    early.set(p.taskId, list.slice(-50))
    if (early.size > 40) early.delete(early.keys().next().value as string)
    return
  }
  applyTask(t, p)
}

function newTask(kind: SetupProgress['kind'], engineId: EngineId | null, label: string, role: Task['role'], ref = ''): Task {
  return { taskId: '', kind, engine: engineId, label, phase: 'queued', message: '', reason: '', st: newStepState(Date.now()), logs: [], role, ref }
}

function attach(t: Task, taskId: string): void {
  t.taskId = taskId
  tasks.set(taskId, t)
  const queued = early.get(taskId)
  early.delete(taskId)
  for (const p of queued ?? []) applyTask(t, p)
  ensureTicker()
  render()
}

function applyTask(t: Task, p: SetupProgress): void {
  t.phase = p.phase
  if (p.message) t.message = p.message
  if (p.reason) t.reason = p.reason
  applyProgress(t.st, p, Date.now())
  if (p.logLine) {
    t.logs.push(...p.logLine.split('\n'))
    if (t.logs.length > 200) t.logs.splice(0, t.logs.length - 200)
  }
  if (isTerminalPhase(p.phase)) void onTaskEnd(t)
  else renderLive()
}

async function onTaskEnd(t: Task): Promise<void> {
  const speed = /warm-up ([\d.]+) tok\/s/.exec(t.message)?.[1]
  if (speed && t.engine) noteMeasuredSpeed(t.engine, Number(speed))
  if (t.role === 'plan') {
    await onPlanStepEnd(t)
  } else if (t.role === 'tune' && tune && tune.task === t) {
    if (t.phase === 'done') {
      tune.state = 'done'
      tune.after = speed ? Number(speed) : null
      if (t.engine) await selectStartedEngine(t.engine)
    } else {
      tune.state = 'failed'
      tune.reason = t.reason || t.message || 'The engine did not restart.'
    }
  } else if (t.role === 'download') {
    if (t.phase === 'done') {
      deps.toast(`${t.label.replace(/^Downloading /, '')} is on this computer`)
      // a Strata download is its launch (row 69): the probe selects it
      if (t.engine === 'strata') await selectStartedEngine('strata')
    } else if (t.phase === 'error') {
      deps.toast(t.reason || t.message || 'The download failed', '!')
    }
    window.setTimeout(() => { if (tasks.get(t.taskId) === t && isTerminalPhase(t.phase)) { tasks.delete(t.taskId); render() } }, 6000)
  } else if (t.role === 'engine') {
    if (t.phase === 'error') deps.toast(t.reason || t.message || 'The engine task failed', '!')
    else if (t.phase === 'done') deps.toast(`${t.label} finished`)
    window.setTimeout(() => { if (tasks.get(t.taskId) === t) { tasks.delete(t.taskId); render() } }, 6000)
  }
  await loadData()
}

function ensureTicker(): void {
  if (ticker !== null) return
  ticker = window.setInterval(() => {
    const running = [...tasks.values()].some((t) => !isTerminalPhase(t.phase)) || busyStart() !== null
    if (!running) {
      if (ticker !== null) window.clearInterval(ticker)
      ticker = null
      return
    }
    renderLive()
  }, 1000)
}

/* ============================================================ render */

function root(): HTMLElement | null {
  return document.querySelector<HTMLElement>('#aiMain')
}

function pageRoot(): HTMLElement | null {
  return document.querySelector<HTMLElement>('#aiPage')
}

function wizardOpen(): boolean {
  return document.querySelector('#connWizardModal')?.classList.contains('open') === true
}

/** Shows the main page, a page, or the Add a provider wizard page. */
function syncPages(): void {
  const main = root()
  const pg = pageRoot()
  const adv = document.querySelector<HTMLElement>('#aiAdvanced')
  const wiz = wizardOpen()
  if (main) main.style.display = !wiz && page === 'main' ? '' : 'none'
  if (adv) adv.style.display = !wiz && page === 'main' ? '' : 'none'
  if (pg) pg.style.display = !wiz && page !== 'main' ? '' : 'none'
}

/** The full render of the current page (keeps the focused search box). */
export function render(): void {
  if (!deps) return
  syncPages()
  if (wizardOpen()) return
  const active = document.activeElement as HTMLElement | null
  const searchFocused = active?.id === 'aiModelSearch'
  const caret = searchFocused ? (active as HTMLInputElement).selectionStart : null
  // the page re-renders on every engine tick: an unchanged page keeps its
  // DOM (a click in progress, a hover, a selection)
  if (page === 'main') {
    // the page left behind keeps no stale copy (task cards, ids)
    const pg = pageRoot()
    if (pg && pg.childElementCount > 0) {
      pg.innerHTML = ''
      pg.removeAttribute('data-sig')
    }
    const box = root()
    const html = mainHtml()
    if (box && box.getAttribute('data-sig') !== sigOf(html)) {
      box.innerHTML = html
      box.setAttribute('data-sig', sigOf(html))
      mountDropdowns(box)
      // the open model's settings live in settingsView (one editor)
      if (modelEditOpen) deps.renderEngineModels()
    }
    renderAdvancedSetup()
  } else {
    const box = pageRoot()
    const html = pageHtml()
    if (box && box.getAttribute('data-sig') !== sigOf(html)) {
      box.innerHTML = html
      box.setAttribute('data-sig', sigOf(html))
      mountDropdowns(box)
    }
  }
  if (searchFocused) {
    const si = document.querySelector<HTMLInputElement>('#aiModelSearch')
    if (si) {
      si.focus()
      if (caret !== null) si.setSelectionRange(caret, caret)
    }
  }
  fillLogs()
}

function sigOf(html: string): string {
  let h = 0
  for (let i = 0; i < html.length; i++) h = (h * 31 + html.charCodeAt(i)) | 0
  return `${html.length}:${h}`
}

/** The parts that move every second (loading bars, install progress). */
function renderLive(): void {
  if (!deps || !deps.isOpen() || wizardOpen()) return
  const active = document.activeElement as HTMLElement | null
  // a page with fields being typed in keeps its DOM; the live parts follow
  if (page === 'config' || (active && active.closest('#aiPage, #aiMain') && active.matches('input, textarea'))) {
    for (const el of document.querySelectorAll<HTMLElement>('[data-live]')) {
      const fresh = liveFragment(el.getAttribute('data-live') ?? '')
      if (fresh !== null) el.outerHTML = fresh
    }
    return
  }
  render()
}

function liveFragment(key: string): string | null {
  if (key === 'install' && install) return installHtml()
  if (key === 'downloads') return downloadsHtml()
  return null
}

/* ---------------- main page ---------------- */

function mainHtml(): string {
  if (!loadedOnce && !probe) {
    return `<h2 class="st-h2">AI</h2><p class="st-sub">Where your AI runs. Everything purr can use, in one place.</p><div class="st-card"><span class="st-line" style="margin:0;">Checking this computer...</span></div>`
  }
  return `<h2 class="st-h2">AI</h2>
    <p class="st-sub">Where your AI runs. Everything purr can use, in one place.</p>
    ${downloadsHtml()}
    <h3 class="st-h3 first">On this computer</h3>
    ${localCardsHtml()}
    <button class="st-dashed" type="button" data-act="open-add-engine" id="aiAddEngine">+ Add an engine on this computer</button>
    <h3 class="st-h3 first">Cloud and other computers</h3>
    ${remoteCardsHtml()}
    <button class="st-dashed last" type="button" data-act="open-provider" id="aiAddProvider">+ Add a cloud provider or another server</button>`
}

/** The amber tip on the card of the engine in use: the Optimize report's
    small-context finding (Apply restarts it with the tuned settings). */
function tipHtml(id: EngineId): string {
  const pid = eng.selectedProvider
  const prov = pid ? eng.providers.find((p) => p.id === pid) : undefined
  const e = prov ? engineOfProvider(prov) : null
  if (e !== id || busyStart() !== null) return ''
  const entry = optimize?.engines.find((x) => x.id === e)
  const f = entry?.findings.find((x) => x.kind === 'small-context')
  if (!entry || !f || !entry.managed || !entry.running) return ''
  return `<div class="st-tip" id="aiTip"><span class="st-tip-text">Tip: ${esc(f.text)}</span><button class="st-btn warn" type="button" data-act="apply-tip" data-engine="${e}"${tipApplying ? ' disabled' : ''}>${tipApplying ? 'Applying...' : 'Apply'}</button></div>`
}

function engineLine(e: EngineStatus, onDisk: number): string {
  const hw = probe?.hardware
  const busy = busyStart()
  const parts: string[] = []
  if (busy && busy.engine === e.id) parts.push('Starting')
  else if (!e.running && ctlEngine() === e.id && ctlStatus() === 'failed') parts.push('Did not start (see Log)')
  else if (!e.running) parts.push('Off')
  else if (hw && hw.gpus.some((g) => g.vramMiB > 0)) parts.push('Uses your GPU')
  else if (hw?.unifiedMiB) parts.push(`Uses your ${machine()}’s GPU`)
  else parts.push('Runs on the CPU')
  if (isExternalEngine(e) || (e.running && e.startedByPurr !== true && managedEngineId() !== e.id)) parts.push('started outside purr')
  if (managedEngineId() === e.id) parts.push(engineAutostart(e.id, deps.getSettings().engineStartOnOpen).on ? 'starts with purr' : 'you start it')
  parts.push(`${onDisk} model${onDisk === 1 ? '' : 's'} on disk`)
  return parts.join(' · ')
}

/** The engine switch: what it does and whether it can. */
function switchState(e: EngineStatus): { on: boolean; disabled: boolean; title: string } {
  const busy = busyStart()
  const starting = busy !== null && busy.engine === e.id
  const on = e.running || starting
  if (starting) return { on: true, disabled: false, title: `Stop ${ENGINE_LABELS[e.id]}` }
  if (e.running) {
    const canStop = e.startedByPurr === true || ctlEngine() === e.id
    return { on, disabled: !canStop, title: canStop ? `Stop ${ENGINE_LABELS[e.id]}` : EXTERNAL_TITLE }
  }
  if (!e.supported) return { on, disabled: true, title: e.unsupportedReason ?? '' }
  if (e.installed === 'none') return { on, disabled: true, title: 'Not installed' }
  if (e.id === 'vllm' && !(managedEngineId() === 'vllm')) return { on, disabled: true, title: VLLM_START_HINT }
  if ((e.id === 'llamacpp' || e.id === 'basalt') && !modelOfEngine(e.id)) return { on, disabled: true, title: 'Get a model for it first' }
  return { on, disabled: false, title: `Start ${ENGINE_LABELS[e.id]}` }
}

function localCardsHtml(): string {
  const cards: string[] = []
  const engines = (probe?.engines ?? []).filter((e) => e.installed !== 'none' || e.running)
  for (const e of engines) cards.push(engineCardHtml(e))
  // local servers purr found that are not one of its engines (LM Studio and
  // friends), and saved connections on this computer
  for (const p of localServers()) cards.push(serverCardHtml(p, true))
  if (cards.length === 0) {
    return '<div class="st-card" id="aiNoEngine"><span class="st-line" style="margin:0;">No engine on this computer yet. Add one below: purr picks what fits this computer and installs it.</span></div>'
  }
  return cards.join('')
}

function engineCardHtml(e: EngineStatus): string {
  const label = ENGINE_LABELS[e.id]
  const onDisk = models.filter((m) => m.engine === e.id && m.downloaded)
    .sort((a, b) => Number(inUseLocal(b)) - Number(inUseLocal(a)))
  const sw = switchState(e)
  const busy = busyStart()
  const rows = onDisk.map((m) => modelRowHtml(e, m, busy)).join('')
  const more = engineHasModels(e) && e.id !== 'vllm'
    ? `<button class="st-btn sm st-btn-ico" type="button" data-act="open-models" data-engine="${e.id}" style="margin-top:6px;">${ICON_SEARCH}<span>Get more models for ${esc(label)}</span></button>`
    : ''
  const vllm = e.id === 'vllm' && !e.running && e.installed !== 'none'
    ? `<div class="st-inline" style="margin-top:8px;"><input class="st-input" id="setupVllmModel" placeholder="Hugging Face model for vLLM (owner/name)" aria-label="Hugging Face model for vLLM" autocomplete="off" value="${esc(vllmModel)}" style="flex:1;min-width:200px;"><button class="st-btn" type="button" data-act="vllm-start" id="setupVllmStart">Start vLLM</button></div>`
    : ''
  const log = logOpen.has(e.id) ? `<div class="st-log" data-log="${e.id}" id="aiLog-${e.id}">${esc((logLines.get(e.id) ?? []).join('\n') || 'No output yet.')}</div>` : ''
  return `<div class="st-card" data-engine-card="${e.id}">
    <div class="st-head">
      ${logoTile(e.id)}
      <div style="flex:1 1 240px;min-width:0;">
        <div class="st-name">${esc(label)} ${engineStateBadge(e)}</div>
        <div class="st-line" data-role="engine-line">${esc(engineLine(e, onDisk.length))}</div>
      </div>
      ${engineRunButtons(e, label, sw)}
      <button class="${sw.on ? 'st-btn st-ico soft' : 'st-btn st-ico'}" type="button" data-act="open-optimize" data-engine="${e.id}" aria-label="Optimize ${esc(label)}" title="Optimize" data-tip="Optimize">${ICON_OPTIMIZE}</button>
      <button class="st-btn st-ico" type="button" data-act="open-config" data-engine="${e.id}" aria-label="${esc(label)} settings" title="Settings" data-tip="Settings">${ICON_SETTINGS}</button>
      <button class="st-btn st-ico${logOpen.has(e.id) ? ' on' : ''}" type="button" data-act="toggle-log" data-engine="${e.id}" aria-expanded="${logOpen.has(e.id)}" aria-label="${esc(label)} log" title="Log" data-tip="Log">${ICON_LOG}</button>
    </div>
    ${tipHtml(e.id)}
    ${log}
    ${rows || more || vllm ? `<div class="st-models">${rows}${onDisk.length === 0 ? `<div class="st-mrow"><span class="st-mname st-line" style="margin:0;">No model on disk yet.</span></div>` : ''}${more}${vllm}</div>` : ''}
  </div>`
}

/** owner 2026-12-17: the delete confirm under a model row - what goes
    (files and sizes), what stays because another model uses it, how the
    engine deletes it; Delete only when something goes */
function deleteConfirmHtml(e: EngineStatus, m: LocalModelInfo, size: string): string {
  const p = deletePlanFor && deletePlanFor.id === m.id ? deletePlanFor : null
  const stops = m.running ? ` purr stops ${esc(ENGINE_LABELS[e.id])} first.` : ''
  let body: string
  let canDelete = true
  if (!p || (!p.plan && !p.error)) {
    body = '<div class="st-d">Checking what this frees...</div>'
    canDelete = false
  } else if (p.error) {
    body = `<div class="st-d">${esc(p.error)}</div>`
    canDelete = false
  } else {
    const plan = p.plan as ModelDeletePlan
    const files = plan.remove.map((r) => `<li><span class="mono-sm">${esc(r.path.split(/[\\/]/).pop() ?? r.path)}</span> <span class="st-note">${esc(gb(r.bytes) || '')}</span></li>`).join('')
    const kept = plan.keep.map((k) => `<li><span class="mono-sm">${esc(k.path.split(/[\\/]/).pop() ?? k.path)}</span> <span class="st-note">${k.usedBy.length ? `used by ${esc(k.usedBy.join(', '))}` : 'protected'}</span></li>`).join('')
    const engineDeletes = plan.remove.length === 0 && plan.keep.length === 0
    canDelete = engineDeletes || plan.remove.length > 0
    body = `<div class="st-d">${esc(plan.how)}${stops}</div>
      ${files ? `<div class="st-d" style="margin-top:6px;">Deleted, frees ${esc(gb(plan.bytes) || '0 GB')}:</div><ul class="st-del-list">${files}</ul>` : ''}
      ${kept ? `<div class="st-d" style="margin-top:6px;">Kept, another model uses it:</div><ul class="st-del-list">${kept}</ul>` : ''}
      ${!canDelete ? '<div class="st-d" style="margin-top:6px;">Nothing to delete: every file of this model is used by another one.</div>' : ''}`
  }
  return `<div class="st-del-confirm" data-role="model-delete-confirm">
    <div class="st-t">Delete ${esc(m.label)}${size ? ` (${esc(size)})` : ''} from disk?</div>
    ${body}
    <div class="st-inline" style="margin-top:8px;">
      <button class="st-btn danger sm" type="button" data-act="delete-model-yes" data-model="${esc(m.id)}"${canDelete ? '' : ' disabled'}>Delete</button>
      <button class="st-btn ghost sm" type="button" data-act="delete-model-no">Keep</button>
    </div>
  </div>`
}

/** owner 2026-12-17: the card's Start / Stop / Restart buttons */
async function runEngineAction(act: string, id: EngineId): Promise<void> {
  if (act === 'engine-stop' || act === 'engine-restart') {
    const stopped = await stopEngine(id)
    if (act === 'engine-stop') deps.toast(stopped ? `${ENGINE_LABELS[id]} stopped` : foreignStopToast(id))
    if (act === 'engine-restart' && !stopped) {
      deps.toast(foreignStopToast(id))
      await loadData()
      return
    }
  }
  if (act === 'engine-start' || act === 'engine-restart') {
    const m = modelOfEngine(id)
    await startManaged(id, m?.id ?? null)
    ensureTicker()
  }
  await loadData()
}

/** owner 2026-12-17: Start, or Stop and Restart, in place of the On/Off
    switch (the same rules: switchState says what can be done and why not) */
function engineRunButtons(e: EngineStatus, label: string, sw: { on: boolean; disabled: boolean; title: string }): string {
  const dis = sw.disabled ? ' disabled' : ''
  if (!sw.on) {
    return `<button class="st-btn st-ico soft" type="button" data-act="engine-start" data-engine="${e.id}" aria-label="Start ${esc(label)}" title="${esc(sw.title)}" data-tip="${esc(sw.title)}"${dis}>${ICON_START}</button>`
  }
  const busy = busyStart()
  const starting = busy !== null && busy.engine === e.id
  const stop = `<button class="st-btn st-ico" type="button" data-act="engine-stop" data-engine="${e.id}" aria-label="Stop ${esc(label)}" title="${esc(sw.title)}" data-tip="${esc(sw.title)}"${dis}>${ICON_STOP}</button>`
  if (starting) return stop
  return `${stop}<button class="st-btn st-ico" type="button" data-act="engine-restart" data-engine="${e.id}" aria-label="Restart ${esc(label)}" title="${sw.disabled ? esc(sw.title) : 'Restart the server'}" data-tip="${sw.disabled ? esc(sw.title) : 'Restart the server'}"${dis}>${ICON_RESTART}</button>`
}

/** owner 2026-12-17: the badge next to the engine's name says its state
    (Running / Starting / Did not start / Stopped) instead of 'system'; where
    it was installed stays in the tooltip */
function engineStateBadge(e: EngineStatus): string {
  const busy = busyStart()
  const starting = busy !== null && busy.engine === e.id
  const failed = !e.running && !starting && ctlEngine() === e.id && ctlStatus() === 'failed'
  const [cls, word] = starting ? ['warn', 'Starting']
    : e.running ? ['ok', 'Running']
    : failed ? ['bad', 'Failed']
    : ['muted', 'Stopped']
  const where = e.installed === 'system' ? systemBadgeTitle(e) : e.installed === 'purr' ? 'Installed by purr.' : ''
  return `<span class="st-pill badge ${cls}" data-role="engine-state-badge" data-state="${word.toLowerCase()}"${where ? ` title="${esc(where)}"` : ''}><span class="st-pill-dot"></span>${word}</span>`
}

/** what the 'system' badge means (row 82 part 5) */
function systemBadgeTitle(e: EngineStatus): string {
  const where = e.binary ? ` (${e.binary})` : ''
  if (e.pickedByUser) return `The program you chose with 'Use an existing install'${where}. purr uses it as it is and never updates or removes it.`
  if (e.systemByPurr) return `Installed by purr with ${ENGINE_LABELS[e.id]}'s own installer, into its standard location${where}. purr updates it with Install but never deletes it.`
  return `Installed outside purr${where}. purr uses it as it is and never updates or removes it.`
}

function modelRowHtml(e: EngineStatus, m: LocalModelInfo, busy: ReturnType<typeof busyStart>): string {
  const size = gb(m.sizeBytes)
  const loadingHere = busy !== null && busy.engine === e.id && busy.modelId === m.id
  const inUse = !loadingHere && inUseLocal(m)
  const acts = modelActions(e.id, m)
  let right = ''
  // owner 2026-12-17: Delete is the last button of the row (after Edit)
  let trash = ''
  if (loadingHere && busy) {
    right = `<span class="st-loading" data-role="model-loading">${barHtml(busy.pct)}<span>${esc(loadText(busy))}</span></span>`
  } else if (inUse) {
    const engineOn = e.running
    // owner 2026-12-17: the loaded model can be unloaded from its row, to
    // free the memory for another one; the card's Stop stays for the server
    right = `<span class="st-pill${engineOn ? '' : ' muted'}" data-role="model-in-use">${engineOn ? 'In use' : 'Selected'}</span>`
      + (engineOn ? `<button class="st-btn ghost sm" type="button" data-act="unload-model" data-engine="${e.id}" data-model="${esc(m.id)}" title="Unload this model from memory" data-tip="Unload this model from memory">Unload</button>` : '')
  } else if (confirmDelete === m.id) {
    right = ''
  } else {
    const canUse = acts.includes('start') || (m.running === true)
    // owner 2026-12-17: a model not in memory yet says what the button does
    // (Load model); one already running keeps Use (it switches to it)
    const use = canUse ? `<button class="st-btn use" type="button" data-act="use-model" data-engine="${e.id}" data-model="${esc(m.id)}">${m.running === true ? 'Use' : 'Load model'}</button>` : ''
    const del = acts.includes('delete')
      ? `<button class="st-btn st-ico st-ico-del" type="button" data-act="delete-model" data-model="${esc(m.id)}" aria-label="Delete ${esc(m.label)} from disk" title="Delete from disk" data-tip="Delete from disk">${TRASH}</button>`
      : '' // owner 2026-12-17: no 'kept by <engine>' note; removeNote stays in the data
    right = use
    trash = del
  }
  const incomplete = m.incomplete === true
    ? `<span class="st-pill muted" data-role="model-incomplete" title="${esc(incompleteTip(m))}">Incomplete</span>`
    : ''
  // owner 2026-12-17: each model has its own settings, opened here (the
  // engine's Settings page keeps the engine's own settings only)
  const open = modelEditOpen === m.id
  const edit = m.downloaded
    ? `<button class="st-btn st-ico${open ? ' on' : ''}" type="button" data-act="model-settings" data-engine="${e.id}" data-model="${esc(m.id)}" aria-expanded="${open}" aria-label="${open ? 'Close the settings of' : 'Settings of'} ${esc(m.label)}" title="${open ? 'Close' : 'Model settings'}" data-tip="${open ? 'Close' : 'Model settings'}">${open ? ICON_CLOSE : ICON_EDIT}</button>`
    : ''
  const editor = open
    ? `<div class="st-model-editor"><div class="st-model-run" data-role="model-run">${modelRunHtml(e, m)}</div><div data-role="engine-model-editor" data-conn="purr:${e.id}" data-name="${esc(servedNameOf(e.id, m))}"></div></div>`
    : ''
  const confirm = confirmDelete === m.id ? deleteConfirmHtml(e, m, size) : ''
  return `<div class="st-mrow" data-role="model-row" data-model-id="${esc(m.id)}"><span class="st-mname" title="${esc(m.fileName ?? m.id)}">${esc(m.label)}</span>${incomplete}<span class="st-size">${esc(size)}</span>${right}${confirm ? '' : edit}${confirm ? '' : trash}</div>${confirm}${confirm ? '' : editor}`
}

/** Local servers purr found that are none of its engines, and the saved
    connections on this computer (a loopback address, no cloud preset). */
function localServers(): ProviderInfo[] {
  const saved = deps.getSettings().endpoints
  const out: ProviderInfo[] = []
  for (const ep of saved) {
    if (ep.preset || !isLoopback(ep.baseUrl) || /^purr:/.test(ep.id)) continue
    // owner 2026-12-17: a saved connection hides behind an engine card only
    // when it is that engine's own address; an Ollama saved on another port
    // is a server of its own (with Edit and Remove)
    if (coveredByEngineCard(ep)) continue
    out.push(ep)
  }
  const savedIds = new Set(saved.map((e) => e.id))
  for (const p of eng.providers) {
    if (savedIds.has(p.id) || /^purr:/.test(p.id) || !isLoopback(p.baseUrl)) continue
    if (autoCoveredBySaved(p.baseUrl, saved)) continue
    const e = engineOfProvider(p)
    if (e && (probe?.engines ?? []).some((x) => x.id === e && (x.installed !== 'none' || x.running))) continue
    out.push(p)
  }
  return out
}

/** The engine card already stands for this connection: same engine, and its
    address is the engine's (the running engine's, else its default port). */
function coveredByEngineCard(p: ProviderInfo): boolean {
  const id = engineOfProvider(p)
  if (!id) return false
  const e = (probe?.engines ?? []).find((x) => x.id === id && (x.installed !== 'none' || x.running))
  if (!e) return false
  const defaults: Partial<Record<EngineId, string>> = { ollama: '127.0.0.1:11434', strata: '127.0.0.1:8080' }
  const engineAddr = e.baseUrl ? hostPort(e.baseUrl) : defaults[id] ?? null
  if (!engineAddr) return true
  const norm = (a: string) => a.replace(/^localhost(?=:)/, '127.0.0.1')
  return norm(hostPort(p.baseUrl)) === norm(engineAddr)
}

function remoteConnections(): ProviderInfo[] {
  const saved = deps.getSettings().endpoints
  const out = saved.filter((ep) => !/^purr:/.test(ep.id) && (ep.preset !== undefined || !isLoopback(ep.baseUrl)))
  const savedIds = new Set(saved.map((e) => e.id))
  for (const p of eng.providers) {
    if (savedIds.has(p.id) || /^purr:/.test(p.id) || isLoopback(p.baseUrl)) continue
    if (autoCoveredBySaved(p.baseUrl, saved)) continue
    out.push(p)
  }
  return out
}

function remoteCardsHtml(): string {
  return remoteConnections().map((p) => serverCardHtml(p, false)).join('')
}

function serverCardHtml(p: ProviderInfo, local: boolean): string {
  const saved = deps.getSettings().endpoints.some((e) => e.id === p.id)
  const live = eng.providers.find((x) => x.id === p.id)
  const online = live ? live.online !== false : false
  const own = eng.models.filter((m) => m.providerId === p.id)
  const inUse = eng.selectedProvider === p.id && !!eng.selected
  let line: string
  if (p.preset) {
    const key = p.hasKey === true || live?.hasKey === true ? 'Key saved' : 'No key saved'
    const model = inUse ? eng.selected : (own.length ? `${own.length} model${own.length === 1 ? '' : 's'}` : (online ? 'no models listed' : 'not answering'))
    line = `${key} · ${model}`
  } else {
    const first = inUse ? eng.selected : own[0]?.name
    const why = !online ? endpointStatuses[p.id]?.reason ?? null : null
    line = [hostPort(p.baseUrl), online ? 'reachable' : (why ? `not answering: ${why}` : 'not answering'), first ?? ''].filter(Boolean).join(' · ')
  }
  if (p.preset && !online && endpointStatuses[p.id]?.reason) line = `${line} · ${endpointStatuses[p.id]!.reason}`
  const optEntry = local ? optimize?.engines.find((x) => !MANAGED_IDS.includes(x.id as EngineId) && x.baseUrl && hostPort(x.baseUrl) === hostPort(p.baseUrl)) : undefined
  return `<div class="st-card st-head" data-conn-card="${esc(p.id)}" style="gap:10px;">
    ${logoTile(providerLogoId(p))}
    <div style="flex:1 1 240px;min-width:0;">
      <div class="st-name">${esc(p.label)}</div>
      <div class="st-line" data-role="conn-line">${esc(line)}</div>
    </div>
    ${inUse && local ? '<span class="st-pill" data-role="conn-in-use">In use</span>' : ''}
    ${optEntry ? `<button class="st-btn st-ico soft" type="button" data-act="open-optimize" data-engine="${esc(optEntry.id)}" aria-label="Optimize ${esc(p.label)}" title="Optimize" data-tip="Optimize">${ICON_OPTIMIZE}</button>` : ''}
    ${saved ? `<button class="st-btn st-ico" type="button" data-act="edit-conn" data-conn="${esc(p.id)}" aria-label="Edit ${esc(p.label)}" title="Edit" data-tip="Edit">${ICON_EDIT}</button>` : '<span class="st-note">found on this computer</span>'}
    ${saved ? '' : serverModelRowsHtml(p, own)}
  </div>`
}

/** owner 2026-12-17: a server purr found but that is not saved has no Edit
    page, so its models (and their own settings: sampling, thinking,
    context) are listed on its card, each with Edit, like an engine's. */
function serverModelRowsHtml(p: ProviderInfo, own: ModelMeta[]): string {
  if (own.length === 0) return ''
  const rows = own.map((m) => {
    const key = `srv:${p.id}:${m.name}`
    const open = modelEditOpen === key
    const edit = `<button class="st-btn st-ico${open ? ' on' : ''}" type="button" data-act="model-settings" data-model="${esc(key)}" aria-expanded="${open}" aria-label="${open ? 'Close the settings of' : 'Settings of'} ${esc(m.name)}" title="${open ? 'Close' : 'Model settings'}" data-tip="${open ? 'Close' : 'Model settings'}">${open ? ICON_CLOSE : ICON_EDIT}</button>`
    const editor = open ? `<div class="st-model-editor"><div data-role="engine-model-editor" data-conn="${esc(p.id)}" data-name="${esc(m.name)}"></div></div>` : ''
    return `<div class="st-mrow" data-role="server-model-row" data-model-id="${esc(m.name)}"><span class="st-mname" title="${esc(m.name)}">${esc(m.displayName ?? m.name)}</span>${edit}</div>${editor}`
  }).join('')
  return `<div class="st-models" style="flex:1 1 100%;">${rows}</div>`
}

function downloadsHtml(): string {
  const list = [...tasks.values()].filter((t) => t.role === 'download' || t.role === 'engine')
  if (list.length === 0) return '<div data-live="downloads"></div>'
  return `<div data-live="downloads">${list.map((t) => taskCardHtml(t, null)).join('')}</div>`
}

/** One task card: title, Step N of M, the bar, the figures, Cancel and the
    live log under Details (open by default for the install). */
function taskCardHtml(t: Task, step: { n: number; of: number; title: string } | null, detailsOpen = false): string {
  const d = stepDisplay(t.st, Date.now())
  const title = step ? step.title : t.label
  const ended = isTerminalPhase(t.phase)
  const failed = t.phase === 'error' || t.phase === 'cancelled'
  const stepPill = step ? ` <span class="st-pill badge">Step ${step.n} of ${step.of}</span>` : ''
  const stall = d.stall > 0 ? `<div class="st-warnline" data-role="task-stall" style="margin-top:6px;">${esc(d.stallText)}</div>` : ''
  const stallActs = d.stall === 2 && !ended
    ? `<div class="st-inline" style="margin-top:6px;"><button class="st-btn sm" type="button" data-act="task-retry" data-task="${esc(t.taskId)}">Retry</button></div>`
    : ''
  const err = failed ? `<div class="st-err" data-role="task-error" style="margin-top:6px;">${esc(t.phase === 'cancelled' ? 'Cancelled.' : (t.reason || t.message || 'The step failed.'))}</div>` : ''
  const log = t.logs.length ? t.logs.join('\n') : 'Waiting for the first output...'
  return `<div class="st-card" data-task-card="${esc(t.taskId)}" data-task-name="${esc(`${t.label} ${t.ref}`.trim())}" data-phase="${t.phase}" style="padding:16px;">
    <div class="st-name sm">${esc(title)}${stepPill}</div>
    <div style="margin:10px 0 6px;">${barHtml(ended && !failed ? 100 : d.barPct, `lg${d.warn ? '' : ''}`)}</div>
    <div class="st-line" style="margin:0;" data-role="task-stats">${esc(d.stats || 'Starting...')}</div>
    ${err}${stall}${stallActs}
    <details class="st-details"${detailsOpen ? ' open' : ''}><summary>Details</summary>
      <div class="st-log" data-role="task-log">${esc(log)}</div>
      ${d.stall === 0 && !ended ? '<div class="st-note" style="margin-top:6px;">If nothing moves for 45 s you will see it here, with Retry.</div>' : ''}
    </details>
    ${!ended ? `<div class="st-foot" style="margin-top:12px;"><button class="st-btn ghost" type="button" data-act="task-cancel" data-task="${esc(t.taskId)}">Cancel</button></div>` : ''}
  </div>`
}

/* ---------------- pages ---------------- */

function backHtml(): string {
  return '<button class="st-btn st-back" type="button" data-act="back" aria-label="Back to AI"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>Back</button>'
}

function pageHtml(): string {
  if (page === 'models') return modelsPageHtml()
  if (page === 'addEngine') return addEngineHtml()
  if (page === 'config') return configHtml()
  if (page === 'optimize') return optimizeHtml()
  return ''
}

interface StoreRow {
  key: string
  name: string
  tag: '' | 'In use' | 'Installed'
  line: string
  btn: 'In use' | 'Use' | 'Download' | 'Too large'
  act: string
  attrs: string
}

/** The Change model list: local installed first, then the models purr can
    download for the installed engines, then the AI servers and the cloud
    (the same list as the chat's model picker). */
function storeRows(): StoreRow[] {
  const rows: StoreRow[] = []
  // owner 2026-12-17: opened from an engine card ('+ Get more models for
  // <engine>'), the page lists only that engine's models - no servers, no cloud
  const only = pageEngine && (MANAGED_IDS as string[]).includes(pageEngine) ? pageEngine as EngineId : null
  const installedEngines = (probe?.engines ?? []).filter((e) => engineHasModels(e) && (!only || e.id === only))
  for (const m of models.filter((x) => x.downloaded && (!only || x.engine === only))) {
    const using = inUseLocal(m)
    const sp = measuredSpeed(m.engine)
    rows.push({
      key: `local:${m.id}`,
      name: m.label,
      tag: using ? 'In use' : 'Installed',
      line: [gb(m.sizeBytes), ENGINE_LABELS[m.engine], using && sp ? `measured ${Math.round(sp)} tok/s` : ''].filter(Boolean).join(' · '),
      btn: using ? 'In use' : 'Use',
      act: 'use-model',
      attrs: `data-engine="${m.engine}" data-model="${esc(m.id)}"`,
    })
  }
  for (const e of installedEngines) {
    for (const m of models.filter((x) => x.engine === e.id && !x.downloaded && !x.custom)) {
      const rec = recs.find((r) => r.model.id === m.id)
      const tl = tooLarge.find((t) => t.model.id === m.id)
      const fit = rec
        ? (rec.spareMiB > 0 ? `fits with ${gbMib(rec.spareMiB)} to spare` : 'fits')
        : tl ? tl.reason : ''
      rows.push({
        key: `dl:${m.id}`,
        name: m.label,
        tag: '',
        line: [gb(m.sizeBytes), ENGINE_LABELS[e.id], fit, rec?.speed ? formatSpeed(rec.speed) + ' (estimate)' : ''].filter(Boolean).join(' · '),
        btn: tl ? 'Too large' : 'Download',
        act: tl ? '' : 'download-model',
        attrs: `data-engine="${e.id}" data-model="${esc(m.id)}"`,
      })
    }
  }
  if (only) return rows
  const localEngineProviders = new Set(eng.providers.filter((p) => engineOfProvider(p) !== null).map((p) => p.id))
  const groups = [...new Set(eng.models.map((m) => m.providerId))].filter((pid) => !localEngineProviders.has(pid))
  for (const pid of groups) {
    const prov = eng.providers.find((p) => p.id === pid)
    if (!prov) continue
    const own = eng.models.filter((m) => m.providerId === pid)
    const where = prov.preset ? `Cloud · ${PRESET_LABELS[prov.preset] ?? prov.label}` : isLoopback(prov.baseUrl) ? `On this computer · ${prov.label}` : prov.label
    const sorted = [...own].sort((a, b) => Number(b.name === eng.selected && pid === eng.selectedProvider) - Number(a.name === eng.selected && pid === eng.selectedProvider))
    const shown = sorted.slice(0, 8)
    for (const m of shown) {
      const using = pid === eng.selectedProvider && m.name === eng.selected
      rows.push({
        key: `remote:${pid}:${m.name}`,
        name: m.displayName ?? m.name,
        tag: using ? 'In use' : '',
        line: [where, prov.online !== false ? 'ready' : 'not answering', ctxK(m.contextLength) ? `${ctxK(m.contextLength)} context` : ''].filter(Boolean).join(' · '),
        btn: using ? 'In use' : 'Use',
        act: 'use-remote',
        attrs: `data-provider="${esc(pid)}" data-name="${esc(m.name)}"`,
      })
    }
    if (own.length > shown.length) {
      rows.push({ key: `more:${pid}`, name: `${own.length - shown.length} more on ${prov.label}`, tag: '', line: 'Type a name above to find one.', btn: 'Use', act: '', attrs: '' })
    }
  }
  return rows
}

function storeRowHtml(r: StoreRow): string {
  const tagCls = r.tag === 'In use' ? 'st-pill badge' : 'st-pill badge muted'
  const btnCls = r.btn === 'Download' ? 'st-btn primary' : 'st-btn'
  const disabled = r.btn === 'In use' || r.btn === 'Too large' || !r.act
  const btn = r.act === '' && r.key.startsWith('more:') ? '' : `<button class="${btnCls}" type="button"${r.act ? ` data-act="${r.act}"` : ''} ${r.attrs}${disabled ? ' disabled' : ''}>${esc(r.btn)}</button>`
  return `<div class="st-item" data-store-row="${esc(r.key)}"><div class="st-item-text"><div class="st-name sm">${esc(r.name)}${r.tag ? ` <span class="${tagCls}">${esc(r.tag)}</span>` : ''}</div><div class="st-line">${esc(r.line)}</div></div>${btn}</div>`
}

function searchRowHtml(r: ModelSearchView, i: number): string {
  const fitCls = r.fits ? 'st-pill badge ok' : 'st-pill badge warn'
  const line = [gb(r.sizeBytes), r.source, `runs on ${ENGINE_LABELS[r.engine]}`, r.needText].filter(Boolean).join(' · ')
  let btn: string
  if (r.installed) btn = `<button class="st-btn" type="button" data-act="use-model" data-engine="${r.engine}" data-model="${esc(r.id)}">Use</button>`
  else if (r.download && r.fits) btn = `<button class="st-btn primary" type="button" data-act="download-search" data-index="${i}">Download</button>`
  else if (r.download) btn = `<button class="st-btn" type="button" data-act="download-search" data-index="${i}" title="${esc(r.needText)}">Download</button>`
  else btn = `<button class="st-btn" type="button" disabled title="${esc(r.needText)}">${r.fits ? 'Not downloadable' : 'Too large'}</button>`
  return `<div class="st-item" data-search-row="${esc(r.id)}"><div class="st-item-text"><div class="st-name sm">${esc(r.name)} <span class="${fitCls}">${esc(r.fitText)}</span></div><div class="st-line">${esc(line)}</div></div>${btn}</div>`
}

function modelsPageHtml(): string {
  const q = query.trim()
  const only = pageEngine && (MANAGED_IDS as string[]).includes(pageEngine) ? pageEngine as EngineId : null
  let list: string
  if (q) {
    const usable = storeRows().filter((r) => r.act !== '' && r.name.toLowerCase().includes(q.toLowerCase()) && !r.key.startsWith('dl:'))
    const res = (searchResults ?? []).filter((r) => !only || r.engine === only)
    const found = [...usable.map(storeRowHtml), ...res.map((r, i) => ({ r, i })).filter(({ r }) => !usable.some((u) => u.key === `local:${r.id}`)).map(({ r, i }) => searchRowHtml(r, i))]
    const note = searchNote ? `<div class="st-warnline" id="aiSearchNote" style="margin-bottom:10px;">${esc(searchNote)}</div>` : ''
    list = note + (searching && found.length === 0
      ? '<div class="st-note" id="aiSearching">Searching...</div>'
      : found.length ? found.join('') + (searching ? '<div class="st-note" id="aiSearching">Searching...</div>' : '') : `<div class="st-empty">Nothing matches "${esc(q)}".</div>`)
  } else {
    const rows = storeRows()
    list = rows.length ? rows.map(storeRowHtml).join('') : `<div class="st-empty">${only ? `No model for ${esc(ENGINE_LABELS[only])} yet.` : 'No model yet. Add an engine on this computer or a cloud provider.'}</div>`
  }
  const title = only ? `Models for ${ENGINE_LABELS[only]}` : 'Change model'
  const sub = only
    ? `The models ${ENGINE_LABELS[only]} has on this ${machine()} and the ones you can download for it.`
    : 'Everything you can use: on this computer, on your AI server and in the cloud. The same list as the model picker in the chat.'
  const scope = only ? `Shows only models that run on ${ENGINE_LABELS[only]}.` : searchScopeText(machine())
  return `${backHtml()}
    <h2 class="st-h2 st-page-title">${esc(title)}</h2>
    <p class="st-sub" style="margin-bottom:12px;">${esc(sub)}</p>
    <label class="st-label" for="aiModelSearch">Looking for a specific model?</label>
    <input class="st-input search" id="aiModelSearch" type="search" placeholder="Search by name, e.g. qwen coder, llama 70b, gemma" value="${esc(query)}" autocomplete="off">
    <div class="st-note" style="margin-bottom:14px;">${esc(scope)}</div>
    ${downloadsHtml()}
    <div id="aiStoreList">${list}</div>`
}

function hardwareLine(): string {
  const hw = probe?.hardware
  if (!hw) return ''
  const vram = hw.gpus.filter((g) => g.vramMiB > 0)
  if (hw.unifiedMiB) {
    const chip = hw.cpuModel || 'Apple Silicon'
    return `Your ${machine()}: ${chip} · ${gbMib(hw.unifiedMiB)} memory (read from this computer)`
  }
  const gpu = vram.length ? vram.map((g) => `${g.name} · ${gbMib(g.vramMiB)} VRAM`).join(', ') : 'no GPU'
  return `Your ${machine()}: ${gpu} · ${gbMib(hw.totalRamMiB)} RAM (read from this computer)`
}

function fitWords(r: Recommendation): string {
  if (r.spareMiB >= 4096) return 'fits your memory with room to spare'
  return 'fits your memory'
}

function speedText(r: Recommendation): string {
  if (!r.speed) return ''
  return `${formatSpeed(r.speed)} (${r.speed.basis === 'measured' ? 'measured' : 'estimate'})`
}

function addEngineHtml(): string {
  if (install) {
    return `${backHtml()}<h2 class="st-h2 st-page-title">Add an engine</h2><p class="st-sub">${esc(hardwareLine())}</p>${installHtml()}`
  }
  const top = recs[0]
  const rec = top
    ? `<div class="st-card accent" id="aiRecommended" style="margin-bottom:12px;">
        <div class="st-h3 first" style="color:var(--accent);margin-bottom:6px;">Recommended for your ${machine()}</div>
        <div class="st-head">${logoTile(top.engine)}<div style="font-size:16px;font-weight:600;">${esc(ENGINE_LABELS[top.engine])} with ${esc(top.model.label)}</div></div>
        <div class="st-line" style="margin-top:4px;" title="${esc(top.speed ? speedSourceTip(top.speed) : (top.why ?? top.reason))}">${esc([`${gb(top.model.sizeBytes)} download`, fitWords(top), speedText(top)].filter(Boolean).join(' · '))}</div>
        ${top.why ? `<div class="st-note" style="margin-top:4px;">${esc(top.why)}</div>` : ''}
        <button class="st-btn big primary" type="button" data-act="install-rec" data-rec="0" id="aiInstallRec" style="margin-top:12px;">Install</button>
      </div>`
    : `<div class="st-card"><span class="st-line" style="margin:0;">No recommendation fits this ${machine()}. Pick an option below or use an existing install.</span></div>`
  const other: string[] = []
  recs.slice(1).forEach((r, i) => {
    other.push(optionRow(r.engine, `${ENGINE_LABELS[r.engine]} with ${r.model.label}`, `Fits your ${machine()}`, 'ok',
      [`${gb(r.model.sizeBytes)} download`, 'fits', speedText(r)].filter(Boolean).join(' · '),
      `<button class="st-btn" type="button" data-act="install-rec" data-rec="${i + 1}">Install</button>`, false))
  })
  for (const e of probe?.engines ?? []) {
    if (e.installed === 'none' || e.running || !e.supported) continue
    const m = modelOfEngine(e.id)
    other.push(optionRow(e.id, ENGINE_LABELS[e.id], 'Installed', 'ok',
      `Found on this ${machine()} · ${m ? `purr starts it with ${m.label}` : 'get a model for it in Change model'}`,
      m ? `<button class="st-btn" type="button" data-act="connect-engine" data-engine="${e.id}">Connect</button>` : `<button class="st-btn" type="button" data-act="open-models" data-engine="${e.id}">Get a model</button>`, false))
  }
  for (const t of tooLarge) {
    other.push(optionRow(t.engine, `${ENGINE_LABELS[t.engine]} with ${t.model.label}`, 'Too large', 'warn', `${gb(t.model.sizeBytes)} download · ${t.reason}`, '', true))
  }
  for (const e of probe?.engines ?? []) {
    if (e.supported) continue
    other.push(optionRow(e.id, ENGINE_LABELS[e.id], `Not for this ${machine()}`, 'muted', e.unsupportedReason ?? `Not supported on this ${machine()}`, '', true))
  }
  const pickable = (probe?.engines ?? []).filter((e) => e.supported && e.installed === 'none' && !e.running)
  // the engine alone (no model): what the old manager's Install offered
  const installOnly = (probe?.engines ?? []).filter((e) => engineRowButtons(e).some((b) => b.act === 'install'))
  const existing = existingOpen
    ? `<div class="st-inline" id="aiExistingChoice" style="margin-top:8px;"><span class="st-note" style="flex-basis:100%;">Already installed, but purr did not find it? Pick the engine, then choose its program file (for example <span class="mono">strata</span> in its <span class="mono">bin</span> folder, <span class="mono">ollama</span>, or <span class="mono">llama-server</span>). purr checks that it runs before using it.</span>${pickable.map((e) => `<button class="st-btn sm" type="button" data-act="use-existing" data-engine="${e.id}">${esc(ENGINE_LABELS[e.id])}</button>`).join('') || '<span class="st-note">Every engine is already found.</span>'}</div>
      ${installOnly.length ? `<div class="st-inline" id="aiInstallOnly" style="margin-top:8px;"><span class="st-note" style="flex-basis:100%;margin-top:6px;">Not installed yet and you want only the engine? purr installs it now; you pick a model later.</span>${installOnly.map((e) => `<button class="st-btn sm" type="button" data-act="engine-install" data-engine="${e.id}">${esc(ENGINE_LABELS[e.id])}</button>`).join('')}</div>` : ''}`
    : ''
  return `${backHtml()}
    <h2 class="st-h2 st-page-title">Add an engine</h2>
    <p class="st-sub">${esc(hardwareLine())}</p>
    ${rec}
    ${other.length ? `<h3 class="st-h3" style="margin-top:18px;">Other options</h3>${other.join('')}` : ''}
    <button class="st-link sm" type="button" data-act="toggle-existing" id="aiUseExisting" style="margin-top:4px;" aria-expanded="${existingOpen}">Use an existing install...</button>
    ${existing}
    <div style="margin-top:12px;">${downloadsHtml()}</div>`
}

function optionRow(logo: string, name: string, badge: string, badgeCls: string, line: string, btn: string, dim: boolean): string {
  return `<div class="st-item${dim ? ' dim' : ''}" data-option="${esc(logo)}" style="gap:12px;">${logoTile(logo)}<div class="st-item-text"><div class="st-name sm">${esc(name)} <span class="st-pill badge ${badgeCls}">${esc(badge)}</span></div><div class="st-line">${esc(line)}</div></div>${btn}</div>`
}

function stepTitle(s: PlanStep): string {
  if (s.kind === 'install-engine') return `Installing ${ENGINE_LABELS[s.engine]}`
  if (s.kind === 'download-model') return 'Downloading the model files'
  return `Starting ${ENGINE_LABELS[s.engine]}`
}

function installHtml(): string {
  if (!install) return ''
  const run = install
  if (run.state === 'ready' && run.ready) {
    return `<div class="st-card okc" data-live="install" id="aiInstallReady">
      <div class="st-head">${logoTile(run.rec.engine)}<div style="font-size:16px;font-weight:600;" id="setupReadyLine">Ready: ${esc(run.ready.model)} on ${esc(run.ready.engine)}</div></div>
      <div class="st-line" style="margin-top:4px;">${esc(run.ready.speed ? `${run.ready.speed}. ` : '')}It is now the model purr uses.</div>
      <button class="st-btn big primary" type="button" data-act="install-done" id="aiInstallDone" style="margin-top:12px;">Done</button>
    </div>`
  }
  const s = run.plan[Math.max(0, Math.min(run.index, run.plan.length - 1))]
  const t = run.task
  const step = { n: run.index + 1, of: run.plan.length, title: stepTitle(s) }
  const body = t ? taskCardHtml(t, step, true) : `<div class="st-card" style="padding:16px;"><div class="st-name sm">${esc(step.title)} <span class="st-pill badge">Step ${step.n} of ${step.of}</span></div><div style="margin:10px 0 6px;">${barHtml(null, 'lg')}</div><div class="st-line" style="margin:0;">Starting...</div></div>`
  const failed = run.state === 'failed' || run.state === 'not-ready'
  const acts = failed
    ? `<div class="st-foot">${run.error ? `<span class="st-err" style="flex:1 1 100%;" id="setupNotReady">${esc(run.error)}</span>` : ''}<button class="st-btn primary" type="button" data-act="install-retry" id="setupNotReadyRetry">Retry</button><button class="st-btn ghost" type="button" data-act="install-back">Choose another</button></div>`
    : ''
  return `<div data-live="install" id="aiInstall">${body}${acts}</div>`
}

/* ---------------- engine Settings ---------------- */

function configEngine(): EngineStatus | undefined {
  return pageEngine ? engineStatus(pageEngine) : undefined
}

function configHtml(): string {
  const e = configEngine()
  if (!e) return `${backHtml()}<div class="st-card">This engine is not on this computer.</div>`
  const label = ENGINE_LABELS[e.id]
  const adv = configAdvancedHtml(e)
  // owner 2026-12-17: the model this engine starts with
  const startable = models.filter((m) => m.engine === e.id && m.downloaded && m.incomplete !== true)
  const chosen = deps.getSettings().engineDefaultModel?.[e.id] ?? ''
  const defaultRow = startable.length
    ? `<div class="st-list" style="margin-bottom:14px;"><div class="st-row">
        <div class="st-row-text"><div class="st-t">Model to start</div><div class="st-d">The model ${esc(label)} starts with when you turn it on.</div></div>
        <span data-dd-slot="default-model" data-engine="${e.id}" data-value="${esc(chosen)}" data-ids="${esc(startable.map((m) => m.id).join('\n'))}" data-labels="${esc(startable.map((m) => m.label).join('\n'))}" data-label="Model ${esc(label)} starts with" data-width="240px"></span>
      </div></div>`
    : ''
  return `${backHtml()}
    <h2 class="st-h2 st-page-title">${esc(label)} settings</h2>
    <p class="st-sub" style="margin-bottom:14px;">How ${esc(label)} runs on this ${machine()}. Each model's own settings (context, MTP, sampling) are under Edit on its row.</p>
    ${defaultRow}
    ${engineOwnRowsHtml(e)}
    ${adv}
    <div style="margin-top:12px;">${downloadsHtml()}</div>`
}

function noteFor(e: EngineStatus, value: string, t: EngineTuningPreview): string {
  if (t.overridden) return 'set by you'
  return value ? 'tuned' : `${ENGINE_LABELS[e.id]} default`
}

function fieldControl(f: EngineTuningPreview['fields'][number]): string {
  const v = cfgDraft[f.key] ?? f.value
  if (f.options) {
    // row 34 (B): no native select in the settings; the dropdown component
    // is mounted on this slot (mountDropdowns)
    return `<span data-dd-slot="cfg" data-key="${esc(f.key)}" data-value="${esc(v)}" data-options="${esc(f.options.join('\n'))}" data-label="${esc(fieldTitle(f.key, f.label))}"></span>`
  }
  return `<input class="st-input mono-sm" data-cfg-key="${esc(f.key)}" value="${esc(v)}" aria-label="${esc(fieldTitle(f.key, f.label))}" autocomplete="off" style="width:120px;">`
}

/** Owner 2026-12-17: a model's launch settings (context, MTP/spec, KV ...),
    under Edit on its row of the engine card; Save applies them to that model
    (and restarts the engine when it serves it). A model Strata set up itself
    runs by its own run config: its values are shown, read only. */
function modelRunHtml(e: EngineStatus, m: LocalModelInfo): string {
  const label = ENGINE_LABELS[e.id]
  const head = `<div class="st-t" style="margin-bottom:4px;">How ${esc(label)} runs it</div>`
  if (e.id === 'strata' && m.custom) {
    const rc = m.runConfig
    if (!rc) return `${head}<div class="st-d">Strata's own run config decides how it runs; purr could not read it.</div>`
    // owner 2026-12-17: editable; empty = what Strata's run config says.
    // purr starts the model from its own copy with these changes; Strata's
    // file stays as Strata wrote it
    const o = rc.overrides ?? {}
    const sel = (key: string, current: string, options: string[], title: string, help: string): string =>
      `<div class="st-row" data-cfg-row="${key}"><div class="st-row-text"><label class="st-t">${esc(title)}</label><div class="st-d">${esc(help)}</div></div><span data-dd-slot="cfg" data-key="${esc(key)}" data-value="${esc(o[key] ?? '')}" data-options="${esc(options.join('\n'))}" data-label="${esc(title)}" data-first="Run config (${esc(current)})" data-width="150px"></span><span class="st-note" style="width:90px;">${o[key] ? 'set by you' : 'run config'}</span></div>`
    const inp = (key: string, current: string, title: string, help: string): string =>
      `<div class="st-row" data-cfg-row="${key}"><div class="st-row-text"><label class="st-t">${esc(title)}</label><div class="st-d">${esc(help)}</div></div><input class="st-input mono-sm" data-cfg-key="${key}" value="${esc(o[key] ?? '')}" placeholder="${esc(current)}" aria-label="${esc(title)}" autocomplete="off" style="width:150px;"><span class="st-note" style="width:90px;">${o[key] ? 'set by you' : 'run config'}</span></div>`
    const rows = [
      inp('context', rc.context ? (ctxK(rc.context) || String(rc.context)) : '', 'Context length', 'How much the model can keep in mind. More uses more memory (e.g. 64k).'),
      sel('mtp', rc.mtp ?? 'off', ['on', 'off'], 'MTP', 'Drafts several tokens at once; the answer is the same, usually faster.'),
      inp('spec', rc.spec ? String(rc.spec) : '', 'MTP tokens', 'How many tokens MTP drafts at once (1 to 7).'),
      sel('kv', rc.kv ?? 'int8', ['int8', 'q4_0', 'k8v4', 'fp16'], 'KV format', 'The conversation memory: q4_0 takes half of int8.'),
    ]
    const restart = e.running && modelOfEngine(e.id)?.id === m.id
    return `${head}<div class="st-d" style="margin-bottom:4px;" title="${esc(rc.file)}">Empty fields keep what Strata's run config says. purr starts the model from its own copy; Strata's file is not changed.</div>
      <div data-run-for="${esc(m.id)}">${rows.join('')}</div>
      <div class="st-inline" style="margin-top:8px;">
        <button class="st-btn primary sm" type="button" data-act="cfg-save" data-engine="${e.id}" data-model="${esc(m.id)}">${restart ? `Save and restart ${esc(label)}` : 'Save'}</button>
        <button class="st-btn ghost sm" type="button" data-act="cfg-reset" data-engine="${e.id}" data-model="${esc(m.id)}">Back to the run config</button>
      </div>`
  }
  const t = tuning && tuning.engine === e.id && tuning.modelId === m.id ? tuning : null
  if (!t) return `${head}<div class="st-d">Reading the settings...</div>`
  if (t.fields.length === 0) return `${head}<div class="st-d">${esc(t.line || `${label} has no launch settings for this model.`)}</div>`
  const primary = t.fields.filter((f) => PRIMARY_KEYS.includes(f.key)).sort((a, b) => Number(a.key === 'spec') - Number(b.key === 'spec'))
  const rest = t.fields.filter((f) => !PRIMARY_KEYS.includes(f.key))
  const row = (f: EngineTuningPreview['fields'][number]): string =>
    `<div class="st-row" data-cfg-row="${esc(f.key)}"><div class="st-row-text"><label class="st-t">${esc(fieldTitle(f.key, f.label))}</label><div class="st-d">${esc(fieldHelp(f.key, f.label))}</div></div>${fieldControl(f)}<span class="st-note" style="width:90px;">${esc(noteFor(e, f.value, t))}</span></div>`
  const restart = e.running && modelOfEngine(e.id)?.id === m.id
  return `${head}<div data-run-for="${esc(m.id)}">${primary.map(row).join('')}${rest.map(row).join('')}</div>
    <div class="st-inline" style="margin-top:8px;">
      <button class="st-btn primary sm" type="button" data-act="cfg-save" data-engine="${e.id}" data-model="${esc(m.id)}">${restart ? `Save and restart ${esc(label)}` : 'Save'}</button>
      <button class="st-btn ghost sm" type="button" data-act="cfg-reset" data-engine="${e.id}" data-model="${esc(m.id)}">Reset to purr's values</button>
    </div>`
}

/** owner 2026-12-17: the engine's address with its port ('127.0.0.1:8080'),
    from the running engine; off, nothing (purr picks it at start) */
function serverAddress(e: EngineStatus): string {
  if (!e.baseUrl) return ''
  try {
    const u = new URL(e.baseUrl)
    return u.port ? `${u.hostname}:${u.port}` : u.host
  } catch {
    return e.baseUrl
  }
}

/** Owner 2026-12-17: the engine's own settings (not a model's). */
function engineOwnRowsHtml(e: EngineStatus): string {
  const label = ENGINE_LABELS[e.id]
  const port = (() => { try { return e.baseUrl ? new URL(e.baseUrl).port : '' } catch { return '' } })()
  const auto = engineAutostart(e.id, deps.getSettings().engineStartOnOpen)
  const keep = deps.getSettings().keepEnginesRunning === true
  return `<div class="st-list" style="padding:6px 16px;">
    <div class="st-row" data-cfg-row="port"><div class="st-row-text"><label class="st-t">Server address</label><div class="st-d">Where purr talks to ${esc(label)} on this computer (address and port).</div></div><input class="st-input mono-sm" value="${esc(serverAddress(e) || 'chosen at start')}" aria-label="Server address" readonly style="width:200px;" title="${esc(port ? `Port ${port}` : 'purr picks the port when it starts the engine')}"><span class="st-note" style="width:90px;">set by purr</span></div>
    <div class="st-row"><div class="st-row-text"><label class="st-t">Start ${esc(label)} when purr opens</label><div class="st-d">The engine is ready by the time you type. Off: start it yourself.</div></div><input type="checkbox" class="st-switch" role="switch" id="aiCfgAutostart" data-act="autostart" data-engine="${e.id}" aria-label="Start ${esc(label)} when purr opens"${auto.on ? ' checked' : ''} title="${esc(auto.reason)}"><span class="st-note" style="width:90px;">${auto.on ? 'default' : 'off'}</span></div>
    <div class="st-row"><div class="st-row-text"><label class="st-t">Keep running after purr quits</label><div class="st-d">Leave the engine on for other apps. Applies to every engine purr starts.</div></div><input type="checkbox" class="st-switch" role="switch" id="setupKeepRunning" data-act="keep-running" aria-label="Keep engines running after purr quits"${keep ? ' checked' : ''}><span class="st-note" style="width:90px;"></span></div>
  </div>`
}

function configAdvancedHtml(e: EngineStatus): string {
  const label = ENGINE_LABELS[e.id]
  const btns = engineRowButtons(e)
  const update = btns.some((b) => b.act === 'update') ? `<button class="st-btn" type="button" data-act="engine-update" data-engine="${e.id}">Update ${esc(label)}</button>` : ''
  const remove = btns.some((b) => b.act === 'remove-engine')
    ? (removeEngineAsk
      ? `<span class="st-confirm"><span class="st-confirm-text">Remove ${esc(label)} from this computer?</span><button class="st-btn danger sm" type="button" data-act="engine-remove-yes" data-engine="${e.id}">Remove</button><button class="st-btn ghost" type="button" data-act="engine-remove-no">Keep</button></span>`
      : `<button class="st-btn ghost" type="button" data-act="engine-remove" data-engine="${e.id}">Remove ${esc(label)}</button>`)
    : ''
  const pick = `<button class="st-btn ghost" type="button" data-act="use-existing" data-engine="${e.id}" title="Choose the ${esc(label)} program you already have; purr checks it before using it">Use an existing install...</button>`
  const where = e.binary ? `<div class="st-note" style="margin-top:8px;">Program: <span class="mono-sm">${esc(e.binary)}</span>${e.version ? ` · ${esc(e.version)}` : ''}</div>` : ''
  return `<details class="st-adv" id="aiCfgAdvanced"><summary>Advanced</summary><div class="st-inline" style="margin-top:10px;">${update}${remove}${pick}</div>${where}</details>`
}

/* ---------------- Optimize ---------------- */

function optimizeEntry(): OptimizeEngineEntry | undefined {
  return pageEngine ? optimize?.engines.find((x) => x.id === pageEngine) : undefined
}

function splitFinding(text: string): { title: string; why: string } {
  const i = text.indexOf('. ')
  if (i < 0 || i > 90) return { title: text, why: '' }
  return { title: text.slice(0, i), why: text.slice(i + 2) }
}

function findingHtml(f: OptimizeFinding, x: OptimizeEngineEntry): string {
  const { title, why } = splitFinding(f.text)
  const canApply = x.managed && x.running && f.apply === true
  const step = f.step && !(x.managed && x.running)
    ? `<div class="st-note" style="margin-top:6px;" data-role="opt-step-label">${esc(f.step.label)}</div><div class="st-inline" style="margin-top:4px;"><span class="mono-sm" style="flex:1;min-width:0;overflow-wrap:anywhere;color:var(--st-text-2);" title="${esc(f.step.source)}">${esc(f.step.copyText)}</span><button class="st-btn sm" type="button" data-act="copy-step" data-copy="${esc(f.step.copyText)}">Copy</button></div>`
    : ''
  // a finding that names its launch settings (Strata / Basalt offload)
  // saves them, then restarts; the others are the row 70 auto-tune
  const btn = canApply
    ? f.tune
      ? `<button class="st-btn primary" type="button" data-act="apply-tune" data-engine="${esc(x.id)}" data-kind="${esc(f.kind)}">Apply</button>`
      : `<button class="st-btn primary" type="button" data-act="apply-optimize" data-engine="${esc(x.id)}">Apply</button>`
    : ''
  return `<div class="st-item" data-finding="${esc(f.kind)}" style="gap:12px;"><span class="st-dot warn"></span><div class="st-item-text" style="flex-basis:280px;"><div class="st-t">${esc(title)}</div>${why ? `<div class="st-line">${esc(why)}</div>` : ''}${step}</div>${btn}</div>`
}

function optimizeHtml(): string {
  const x = optimizeEntry()
  const e = pageEngine ? engineStatus(pageEngine) : undefined
  const label = x?.label ?? (e ? ENGINE_LABELS[e.id] : pageEngine ?? '')
  const hw = probe?.hardware
  const hwShort = hw ? (hw.unifiedMiB ? `${hw.cpuModel || 'Apple Silicon'}, ${gbMib(hw.unifiedMiB)}` : `${hw.gpus.find((g) => g.vramMiB > 0)?.name ?? 'no GPU'}, ${gbMib(hw.totalRamMiB)} RAM`) : ''
  const loaded = x?.loadedModel ? ` and ${x.loadedModel}` : ''
  const head = `${backHtml()}
    <h2 class="st-h2 st-page-title">Optimize ${esc(label)}</h2>
    <p class="st-sub">purr checked ${esc(label)}${esc(loaded)} against your ${machine()}${hwShort ? ` (${esc(hwShort)})` : ''}. Apply what you want; Reset to purr's values in its Settings brings the defaults back.</p>`
  if (!optimize) return `${head}<div class="st-card"><span class="st-line" style="margin:0;">Checking...</span></div>`
  if (!x) {
    return `${head}<div class="st-item"><span class="st-dot warn"></span><div class="st-item-text"><div class="st-t">${esc(label)} is not running</div><div class="st-line">Turn it on and purr checks its settings against this ${machine()}.</div></div></div>`
  }
  const canTune = x.managed && x.running && (MANAGED_IDS as string[]).includes(x.id)
  let tuneCard = ''
  if (canTune) {
    const done = tune && tune.engine === x.id && tune.state === 'done'
    const running = tune && tune.engine === x.id && tune.state === 'running'
    const failed = tune && tune.engine === x.id && tune.state === 'failed'
    const title = done ? `Tuned for your ${machine()}` : running ? 'Tuning...' : 'Auto-tune for my hardware'
    let line = `purr picks GPU use, context and speed settings for this ${machine()} and measures the result.`
    if (running && tune?.task) line = stepDisplay(tune.task.st, Date.now()).stats || 'Restarting with the tuned settings...'
    if (done && tune) {
      const after = tune.after !== null ? `measured ${Math.round(tune.after)} tok/s after tuning${tune.before !== null ? ` (was ${Math.round(tune.before)})` : ''}` : 'no speed measured'
      line = [tune.summary, after].filter(Boolean).join(' · ')
    }
    if (failed && tune) line = tune.reason
    tuneCard = `<div class="st-card accent st-head" id="aiAutoTune" style="padding:14px 16px;margin-bottom:14px;" data-state="${done ? 'done' : running ? 'running' : failed ? 'failed' : 'idle'}">
      <div style="flex:1 1 280px;min-width:0;"><div class="st-t" style="font-size:14px;">${esc(title)}</div><div class="${failed ? 'st-err' : 'st-line'}" data-role="tune-line">${esc(line)}</div></div>
      <button class="st-btn primary" type="button" data-act="auto-tune" data-engine="${esc(x.id)}" style="font-size:12.5px;padding:7px 14px;"${running ? ' disabled' : ''}>${done ? 'Tune again' : 'Auto-tune'}</button>
    </div>`
  }
  const findings = x.findings.length
    ? x.findings.map((f) => findingHtml(f, x)).join('')
    : `<div class="st-item" data-finding="none" style="gap:12px;"><span class="st-dot"></span><div class="st-item-text"><div class="st-t">Nothing looks off</div><div class="st-line">${esc(label)} already runs with settings that suit this ${machine()}.</div></div><button class="st-btn fine" type="button" disabled>Fine</button></div>`
  const note = x.note ? `<div class="st-note" style="margin-bottom:8px;">${esc(x.note)}</div>` : ''
  let sugg = ''
  if (x.suggestion) {
    const s = x.suggestion
    const btn = s.installed
      ? `<button class="st-btn" type="button" data-act="use-model" data-engine="${s.engine}" data-model="${esc(s.modelId)}">Use</button>`
      : `<button class="st-btn primary" type="button" data-act="download-model" data-engine="${s.engine}" data-model="${esc(s.modelId)}">Install</button>`
    sugg = `<div class="st-item" data-finding="switch-model" style="gap:12px;"><span class="st-dot warn"></span><div class="st-item-text"><div class="st-t">Switch model: ${esc(s.label)}</div><div class="st-line">${esc(s.reason)}${s.speed ? ` · ${esc(formatSpeed(s.speed))} (estimate)` : ''}</div></div>${btn}</div>`
  }
  // Strata / Basalt: what the engine reports about its experts, drafting
  // and speed (offload.ts offloadSummary), first
  const offload = x.offloadSummary
    ? `<div class="st-card" data-role="opt-offload" style="padding:12px 16px;margin-bottom:14px;"><div class="st-t">What ${esc(label)} reports</div><div class="st-line">${esc(x.offloadSummary)}</div></div>`
    : ''
  return `${head}${offload}${tuneCard}${note}${findings}${sugg}
    <p class="st-note" style="margin:14px 0 0;">For engines you started yourself (outside purr), Optimize shows the exact setting to change, with a copy button, and never edits their files.</p>`
}

/* ---------------- the Advanced block of the AI section ---------------- */

/** Models folder, Hugging Face token, a download by name (what the old
    manager carried and the mockup has no place for). */
function renderAdvancedSetup(): void {
  const box = document.querySelector<HTMLElement>('#aiAdvSetup')
  if (!box) return
  if (box.contains(document.activeElement) && document.activeElement?.matches('input, select, .dd-btn')) return
  const s = deps.getSettings()
  const dir = probe?.hardware.modelsDir ?? s.modelsDir ?? ''
  const unapproved = probe?.modelsDirUnapproved ?? ''
  const token = s.hasHfToken === true && !hfReplacing
    ? `<div class="st-row"><div class="st-row-text"><div class="st-t">Hugging Face token</div><div class="st-d" data-role="hf-token-state">Token set</div></div><button class="st-btn sm" type="button" data-role="hf-token-replace" data-act="hf-replace">Replace</button><button class="st-btn ghost sm" type="button" data-role="hf-token-remove" data-act="hf-remove">Remove</button></div>`
    : `<div class="st-row"><div class="st-row-text"><div class="st-t">Hugging Face token</div><div class="st-d">Optional, for gated models. Stored only on this computer.</div></div><input class="st-input" id="setupHfToken" type="password" placeholder="${s.hasHfToken === true ? 'New Hugging Face token' : 'Hugging Face token'}" aria-label="Hugging Face token" autocomplete="off" style="width:200px;"><button class="st-btn sm" type="button" id="setupHfTokenSave" data-act="hf-save">Save</button>${hfReplacing ? '<button class="st-btn ghost sm" type="button" data-role="hf-token-cancel" data-act="hf-cancel">Cancel</button>' : ''}</div>`
  const html = `<div class="st-list">
    <div class="st-row" id="setupModelsDirBox"><div class="st-row-text"><div class="st-t">Models folder</div><div class="st-d mono-sm" id="setupModelsDirPath" title="${esc(dir)}" style="overflow-wrap:anywhere;">${esc(dir)}</div>${unapproved ? `<div class="st-warnline" id="setupModelsDirUnapproved" data-path="${esc(unapproved)}" style="margin-top:4px;">Not approved: ${esc(unapproved)} was not chosen in purr's folder picker, so downloads go to the folder above. Use Choose folder to pick it.</div>` : ''}</div><button class="st-btn${unapproved ? ' primary' : ''} sm" type="button" id="setupChooseFolder" data-act="choose-folder">${unapproved ? 'Choose folder' : 'Choose...'}</button></div>
    ${token}
    <div class="st-row"><div class="st-row-text"><div class="st-t">Download a model by name</div><div class="st-d">An Ollama tag, or a Hugging Face GGUF file (it lands in the models folder and starts with llama.cpp).</div></div>
      <div class="st-row-full st-inline">
        <span data-dd-slot="custom-kind"></span>
        <input class="st-input" id="setupCustomTag" placeholder="Ollama tag (e.g. qwen3:4b)" aria-label="Ollama tag" autocomplete="off" style="flex:1;min-width:140px;">
        <input class="st-input" id="setupCustomRepo" placeholder="HF repo (owner/name)" aria-label="Hugging Face repository" autocomplete="off" style="flex:1;min-width:140px;">
        <input class="st-input" id="setupCustomFile" placeholder="HF file (e.g. models/m.gguf)" aria-label="Hugging Face file" autocomplete="off" style="flex:1;min-width:140px;">
        <button class="st-btn" type="button" id="setupCustomGo" data-act="custom-go">Download</button>
      </div>
    </div>
  </div>`
  if (box.getAttribute('data-sig') === sigOf(html)) return
  box.innerHTML = html
  box.setAttribute('data-sig', sigOf(html))
  mountDropdowns(box)
  // the typed values and the kind live in this module (a re-render keeps them)
  const set = (id: string, v: string): void => { const el = box.querySelector<HTMLInputElement>(id); if (el) el.value = v }
  set('#setupCustomTag', customTag)
  set('#setupCustomRepo', customRepo)
  set('#setupCustomFile', customFile)
  showCustomFields()
}

function showCustomFields(): void {
  const show = (id: string, on: boolean): void => { const f = document.querySelector<HTMLElement>(id); if (f) f.style.display = on ? '' : 'none' }
  show('#setupCustomTag', customKind === 'ollama')
  show('#setupCustomRepo', customKind === 'hf')
  show('#setupCustomFile', customKind === 'hf')
}

/** Row 34 (B) in the redesign: the option fields are the dropdown component
    (positioned against the viewport, never clipped by the scrolling modal),
    mounted on the slots the templates leave. */
function mountDropdowns(root: HTMLElement): void {
  for (const slot of [...root.querySelectorAll<HTMLElement>('[data-dd-slot]')]) {
    const kind = slot.getAttribute('data-dd-slot')
    if (kind === 'custom-kind') {
      const dd = createDropdown({
        id: 'setupCustomKind',
        ariaLabel: 'Custom download kind',
        options: [{ value: 'ollama', label: 'Ollama tag' }, { value: 'hf', label: 'Hugging Face file' }],
        value: customKind,
      })
      dd.setAttribute('data-act', 'custom-kind')
      slot.replaceWith(dd)
    } else if (kind === 'cfg') {
      const key = slot.getAttribute('data-key') ?? ''
      // data-first adds the empty-value entry a native select carried as its
      // first option ("Run config (off)"): the dropdown shows the same label
      const first = slot.getAttribute('data-first')
      const opts = (slot.getAttribute('data-options') ?? '').split('\n').map((o) => ({ value: o, label: o }))
      const dd = createDropdown({
        id: `aiCfg-${key}`,
        ariaLabel: slot.getAttribute('data-label') ?? key,
        options: first ? [{ value: '', label: first }, ...opts] : opts,
        value: slot.getAttribute('data-value') ?? '',
      })
      dd.setAttribute('data-cfg-key', key)
      const width = slot.getAttribute('data-width')
      if (width) dd.style.width = width
      slot.replaceWith(dd)
    } else if (kind === 'default-model') {
      const ids = (slot.getAttribute('data-ids') ?? '').split('\n').filter(Boolean)
      const labels = (slot.getAttribute('data-labels') ?? '').split('\n')
      const dd = createDropdown({
        id: 'aiDefaultModel',
        ariaLabel: slot.getAttribute('data-label') ?? 'Model to start with',
        options: [{ value: '', label: 'The last one used' }, ...ids.map((v, i) => ({ value: v, label: labels[i] ?? v }))],
        value: slot.getAttribute('data-value') ?? '',
      })
      dd.setAttribute('data-act', 'default-model')
      dd.setAttribute('data-engine', slot.getAttribute('data-engine') ?? '')
      const width = slot.getAttribute('data-width')
      if (width) dd.style.width = width
      slot.replaceWith(dd)
    }
  }
}

function fillLogs(): void {
  for (const id of logOpen) {
    const box = document.querySelector<HTMLElement>(`#aiLog-${id}`)
    if (box) box.scrollTop = box.scrollHeight
  }
  for (const el of document.querySelectorAll<HTMLElement>('[data-role="task-log"]')) el.scrollTop = el.scrollHeight
}

/* ============================================================ actions */

export function openPage(p: Page, engineId: string | null = null): void {
  page = p
  pageEngine = engineId
  confirmDelete = null
  removeEngineAsk = false
  if (p === 'models') {
    query = ''
    searchResults = null
    searchNote = ''
  }
  if (p === 'config' && engineId) {
    cfgDraft = {}
  }
  if (p === 'addEngine') existingOpen = false
  render()
  document.querySelector('#settingsMain')?.scrollTo({ top: 0 })
}

async function loadTuning(id: EngineId, modelId?: string): Promise<void> {
  const m = modelId ? models.find((x) => x.id === modelId) : modelOfEngine(id)
  const key = `${id}:${m?.id ?? ''}`
  tuningFor = key
  try {
    const t = await setupApi().tuning({ engine: id, ...(m ? { modelId: m.id } : {}) })
    if (tuningFor !== key) return
    tuning = t
  } catch (err) {
    tuning = { engine: id, modelId: m?.id ?? null, line: err instanceof Error ? err.message : 'The settings could not be read', fields: [], overridden: false }
  }
  render()
}

function readModelOverrides(modelId: string): Record<string, string> {
  const out: Record<string, string> = {}
  const box = [...document.querySelectorAll<HTMLElement>('[data-run-for]')].find((x) => x.getAttribute('data-run-for') === modelId)
  if (!box) return out
  for (const el of box.querySelectorAll<HTMLElement & { value: string }>('[data-cfg-key]')) {
    const k = el.getAttribute('data-cfg-key')
    const v = (el.value ?? el.getAttribute('data-value') ?? '').trim()
    if (k && v) out[k] = v
  }
  return out
}

/** Owner 2026-12-17: saves (or resets) one model's launch settings. */
async function saveModelTuning(engineId: EngineId, modelId: string, reset: boolean): Promise<void> {
  const e = engineStatus(engineId)
  if (!e) return
  const overrides = reset ? null : readModelOverrides(modelId)
  try {
    tuning = await setupApi().tuningSet({ engine: engineId, modelId, overrides })
    cfgDraft = {}
    deps.toast(reset ? 'Back on purr\'s values' : 'Settings saved')
  } catch (err) {
    deps.toast(err instanceof Error ? err.message : 'The settings could not be saved', '!')
    return
  }
  await loadData()
  const serves = e.running && ctlEngine() === engineId && modelOfEngine(engineId)?.id === modelId
  if (serves) {
    deps.toast(`Restarting ${ENGINE_LABELS[engineId]}...`)
    void restartManaged()
  } else if (e.running && modelOfEngine(engineId)?.id === modelId) {
    deps.toast(`Restart ${ENGINE_LABELS[engineId]} to use the new settings`)
  }
  render()
}

function startPlan(rec: Recommendation): void {
  const status = engineStatus(rec.engine) ?? null
  install = { rec, plan: buildWizardPlan(rec, status, models), index: -1, task: null, state: 'running', error: '', ready: null }
  ensureListening()
  advancePlan()
}

function advancePlan(): void {
  if (!install) return
  install.index++
  install.task = null
  install.state = 'running'
  install.error = ''
  if (install.index >= install.plan.length) {
    void finishPlan()
    return
  }
  void runPlanStep(install.plan[install.index])
  render()
}

async function runPlanStep(s: PlanStep): Promise<void> {
  if (!install) return
  const run = install
  const t = newTask(s.kind, s.engine, s.label, 'plan')
  run.task = t
  const api = setupApi()
  try {
    const r = s.kind === 'install-engine'
      ? await api.install({ engine: s.engine })
      : s.kind === 'download-model'
        ? await api.download({ modelId: s.modelId ?? '' })
        : await api.start({ engine: s.engine, ...(s.modelId ? { modelId: s.modelId } : {}) })
    if (install !== run) return
    attach(t, r.taskId)
  } catch (e) {
    if (install !== run) return
    t.phase = 'error'
    t.reason = e instanceof Error ? e.message : 'The step failed'
    run.state = 'failed'
    run.error = t.reason
    render()
  }
}

async function onPlanStepEnd(t: Task): Promise<void> {
  const run = install
  if (!run || run.task !== t) return
  if (t.phase === 'done') {
    advancePlan()
    return
  }
  run.state = 'failed'
  run.error = t.phase === 'cancelled' ? 'Cancelled. Retry picks up where it stopped.' : (t.reason || t.message || 'The step failed.')
  render()
}

async function finishPlan(): Promise<void> {
  const run = install
  if (!run) return
  const engineId = run.plan.find((p) => p.kind === 'start-engine')?.engine ?? run.rec.engine
  const info = await selectStartedEngine(engineId)
  if (install !== run) return
  if (!info || info.online === false || !info.model) {
    run.state = 'not-ready'
    run.index = Math.max(0, run.plan.length - 1)
    run.error = !info || info.online === false
      ? `${ENGINE_LABELS[engineId]} started, but purr could not reach it to connect. It may still be loading the model or it stopped. Retry the start, choose a smaller model, or open the log.`
      : `${ENGINE_LABELS[engineId]} answers, but it lists no model purr can select.`
    render()
    return
  }
  void deps.persist({ setupCompleted: true }, 'Setup finished')
  const sp = measuredSpeed(engineId)
  run.state = 'ready'
  run.ready = {
    model: readyModelName(run.rec.model.label ?? info.model),
    engine: ENGINE_LABELS[engineId],
    speed: sp ? measuredSpeedLine(sp, run.rec.engine === engineId ? run.rec.speed : undefined).replace(/^Measured on your PC/, `Measured on your ${machine()}`) : null,
  }
  await loadData()
}

async function startDownload(modelId: string, engineId: EngineId | null, label: string): Promise<void> {
  await startDownloadReq({ modelId }, engineId, label)
}

async function startDownloadReq(req: { modelId: string } | { custom: import('../../shared/contracts/types').ModelSource }, engineId: EngineId | null, label: string): Promise<void> {
  ensureListening()
  const ref = 'modelId' in req ? req.modelId : req.custom.kind === 'ollama' ? req.custom.tag : req.custom.kind === 'hf' ? req.custom.file : req.custom.model
  const t = newTask('download-model', engineId, `Downloading ${label}`, 'download', ref)
  try {
    const r = await setupApi().download(req)
    attach(t, r.taskId)
    deps.toast(`Downloading ${label}...`)
  } catch (e) {
    deps.toast(e instanceof Error ? e.message : 'The download did not start', '!')
  }
}

async function startCustomDownload(): Promise<void> {
  ensureListening()
  try {
    if (customKind === 'ollama') {
      const tag = customTag.trim()
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(tag)) {
        deps.toast('Enter a valid Ollama tag (e.g. qwen3:4b)', '!')
        return
      }
      const t = newTask('download-model', 'ollama', `Downloading ${tag}`, 'download', tag)
      const r = await setupApi().download({ custom: { kind: 'ollama', tag } })
      attach(t, r.taskId)
    } else {
      const repo = customRepo.trim()
      const file = customFile.trim()
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
        deps.toast('Enter a Hugging Face repository as owner/name', '!')
        return
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._\-/]*$/.test(file) || file.split('/').some((s) => s === '' || s === '.' || s === '..')) {
        deps.toast('Enter a valid file path inside the repository', '!')
        return
      }
      const t = newTask('download-model', 'llamacpp', `Downloading ${file}`, 'download', file)
      // the sha256 of a custom file comes from the tree API in main (§0.7)
      const r = await setupApi().download({ custom: { kind: 'hf', repo, file, sha256: '' } })
      attach(t, r.taskId)
    }
  } catch (e) {
    deps.toast(e instanceof Error ? e.message : 'The download failed', '!')
  }
}

async function useLocal(engineId: EngineId, modelId: string): Promise<void> {
  page = 'main'
  render()
  await startManaged(engineId, modelId)
  ensureTicker()
  render()
}

/* ---------------- the load-conflict confirm (owner 2026-12-17) ----------------
   Loading model B while the engine serves model A: the confirm (#modelLoadModal
   in index.html) offers to stop A and load B; Cancel leaves everything alone. */
let pendingLoad: { engine: EngineId; model: LocalModelInfo } | null = null

function closeModelLoadModal(): void {
  pendingLoad = null
  document.getElementById('modelLoadModal')?.classList.remove('open')
}

/** the model the engine runs now, for the conflict text; empty when no listed
    model is the served one (the wording then names the engine instead) */
function servedModelLabel(engineId: EngineId): string {
  const managed = deps.getSettings().managedEngine
  if (managed && managed.engine === engineId && managed.modelId) {
    const l = labelOfModel(managed.modelId)
    if (l) return l
  }
  const other = models.find((m) => m.engine === engineId && inUseLocal(m))
  return other ? other.label : ''
}

function openModelLoadModal(engineId: EngineId, m: LocalModelInfo): void {
  pendingLoad = { engine: engineId, model: m }
  const served = servedModelLabel(engineId)
  const title = document.getElementById('modelLoadTitle')
  const text = document.getElementById('modelLoadText')
  if (title) title.textContent = `Load "${m.label}"?`
  if (text) {
    text.textContent = served
      ? `"${served}" is running on ${ENGINE_LABELS[engineId]}. The engine serves one model at a time, and the two may not fit in memory together. Stop "${served}" and load "${m.label}" instead?`
      : `${ENGINE_LABELS[engineId]} is running. The engine serves one model at a time, and the two may not fit in memory together. Stop it and load "${m.label}" instead?`
  }
  document.getElementById('modelLoadModal')?.classList.add('open')
  // the least destructive button takes the focus, like the other confirms
  document.getElementById('btnModelLoadCancel')?.focus()
}

async function confirmModelLoad(): Promise<void> {
  const p = pendingLoad
  closeModelLoadModal()
  if (!p) return
  const stopped = await stopEngine(p.engine)
  if (!stopped) {
    deps.toast(foreignStopToast(p.engine), '!')
    return
  }
  await startManaged(p.engine, p.model.id)
  ensureTicker()
  await loadData()
  render()
}

async function runEngineTask(kind: SetupProgress['kind'], engineId: EngineId, label: string, call: () => Promise<{ taskId: string }>): Promise<void> {
  ensureListening()
  const t = newTask(kind, engineId, label, 'engine')
  try {
    const r = await call()
    attach(t, r.taskId)
    deps.toast(`${label}...`)
  } catch (e) {
    deps.toast(e instanceof Error ? e.message : 'The action failed', '!')
  }
}

async function autoTune(id: EngineId): Promise<void> {
  ensureListening()
  const s = deps.getSettings()
  const modelId = s.managedEngine?.engine === id ? s.managedEngine.modelId ?? undefined : modelOfEngine(id)?.id
  tune = { engine: id, task: null, before: measuredSpeed(id), state: 'running', summary: '', after: null, reason: '' }
  render()
  try {
    const res = await setupApi().applyOptimize({ engine: id, ...(modelId ? { modelId } : {}) })
    if (!res.applied || !res.taskId) {
      tune.state = 'failed'
      tune.reason = res.reason ?? 'Nothing to change: the engine already runs with the tuned settings.'
      render()
      return
    }
    tune.summary = res.summary ?? ''
    const t = newTask('start-engine', id, `Tuning ${ENGINE_LABELS[id]}`, 'tune')
    tune.task = t
    attach(t, res.taskId)
  } catch (e) {
    tune.state = 'failed'
    tune.reason = e instanceof Error ? e.message : 'Auto-tune failed'
    render()
  }
}

/** An offload finding's Apply: saves the launch settings it names (the
    same setup:tuning:set as the model's own settings), then restarts the
    engine when it serves that model, like saveModelTuning. */
async function applyFindingTune(engineId: EngineId, kind: string): Promise<void> {
  const f = optimize?.engines.find((x) => x.id === engineId)?.findings.find((y) => y.kind === kind && y.tune)
  if (!f?.tune) return
  try {
    tuning = await setupApi().tuningSet({ engine: f.tune.engine, modelId: f.tune.modelId, overrides: f.tune.overrides })
    cfgDraft = {}
  } catch (err) {
    deps.toast(err instanceof Error ? err.message : 'The settings could not be saved', '!')
    return
  }
  const e = engineStatus(engineId)
  if (e?.running && ctlEngine() === engineId) {
    deps.toast(`Restarting ${ENGINE_LABELS[engineId]}...`)
    void restartManaged()
  } else {
    deps.toast(`Settings saved. Restart ${ENGINE_LABELS[engineId]} to use them`)
  }
  await loadData()
  render()
}

function setLogOpen(id: EngineId, open: boolean): void {
  if (open) logOpen.add(id)
  else logOpen.delete(id)
  if (logTimer !== null) {
    window.clearInterval(logTimer)
    logTimer = null
  }
  if (logOpen.size > 0) {
    void refreshLogs()
    logTimer = window.setInterval(() => { void refreshLogs() }, 1000)
  }
  render()
}

async function refreshLogs(): Promise<void> {
  if (!deps.isOpen()) return
  for (const id of logOpen) {
    try {
      const lines = await setupApi().engineLog({ engine: id })
      logLines.set(id, lines)
      const box = document.querySelector<HTMLElement>(`#aiLog-${id}`)
      if (box) {
        const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 4
        box.textContent = lines.length ? lines.join('\n') : 'No output yet.'
        if (atEnd) box.scrollTop = box.scrollHeight
      }
    } catch { /* the next tick tries again */ }
  }
}

function scheduleSearch(): void {
  if (searchTimer !== null) window.clearTimeout(searchTimer)
  searchSeq++
  if (!query.trim()) {
    searchResults = null
    searchNote = ''
    searching = false
    return
  }
  searching = true
  searchTimer = window.setTimeout(() => { searchTimer = null; void runSearch() }, SEARCH_DEBOUNCE_MS)
}

async function runSearch(): Promise<void> {
  const q = query.trim()
  const seq = ++searchSeq
  if (!q) return
  const res = await searchModels(q, { hardware: probe?.hardware ?? null, models, machine: machine() })
  if (seq !== searchSeq) return
  searching = false
  searchResults = res.rows
  searchNote = res.note
  if (page === 'models') render()
}

async function onClick(ev: Event): Promise<void> {
  const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-act]')
  if (!el || !(el.closest('#aiMain') || el.closest('#aiPage') || el.closest('#aiAdvSetup'))) return
  const act = el.getAttribute('data-act') ?? ''
  if (el.tagName === 'INPUT' || el.tagName === 'SELECT') return // handled on change
  const engineId = el.getAttribute('data-engine') as EngineId | null
  const modelId = el.getAttribute('data-model')
  if (act === 'custom-kind') return
  const api = setupApi()
  try {
    switch (act) {
      case 'back':
        if (install && install.state === 'ready') install = null
        openPage('main')
        void loadData()
        return
      case 'open-models': openPage('models', engineId); return
      case 'open-add-engine': openPage('addEngine'); return
      case 'open-provider': deps.openProvider(null); return
      case 'edit-conn': deps.openProvider(el.getAttribute('data-conn')); return
      case 'open-config': openPage('config', engineId); return
      case 'open-optimize': openPage('optimize', engineId); return
      case 'toggle-log': if (engineId) setLogOpen(engineId, !logOpen.has(engineId)); return
      case 'engine-start':
      case 'engine-stop':
      case 'engine-restart':
        if (engineId) await runEngineAction(act, engineId as EngineId)
        return
      case 'model-settings':
        modelEditOpen = modelEditOpen === modelId ? null : modelId
        cfgDraft = {}
        if (modelEditOpen && engineId) void loadTuning(engineId as EngineId, modelEditOpen)
        render()
        return
      case 'use-model':
        if (engineId && modelId) {
          // owner 2026-12-17: loading a second model while the engine serves
          // one asks first - the engine serves a single model at a time and
          // the two may not fit in memory together (Ollama switches in place)
          const m = models.find((x) => x.id === modelId && x.engine === engineId)
          const e = (probe?.engines ?? []).find((x) => x.id === engineId)
          if (m && e?.running && !inUseLocal(m) && engineId !== 'ollama') openModelLoadModal(engineId as EngineId, m)
          else await useLocal(engineId, modelId)
        }
        return
      case 'unload-model': {
        // owner 2026-12-17: free the loaded model's memory for another one
        if (engineId && modelId) {
          const stopped = await stopEngine(engineId as EngineId)
          deps.toast(stopped ? `${labelOfModel(modelId) || modelId} unloaded from memory` : foreignStopToast(engineId as EngineId), stopped ? undefined : '!')
          await loadData()
          render()
        }
        return
      }
      case 'use-remote': {
        const pid = el.getAttribute('data-provider')
        const name = el.getAttribute('data-name')
        if (pid && name) {
          selectModel(pid, name)
          deps.toast(`Model switched: ${name}`)
          openPage('main')
        }
        return
      }
      case 'download-model':
        if (modelId) await startDownload(modelId, engineId, models.find((m) => m.id === modelId)?.label ?? modelId)
        render()
        return
      case 'download-search': {
        const r = searchResults?.[Number(el.getAttribute('data-index'))]
        if (r?.download) await startDownloadReq(r.download, r.engine, r.name)
        render()
        return
      }
      case 'delete-model': {
        confirmDelete = modelId
        modelEditOpen = null
        const id = modelId
        deletePlanFor = id ? { id, plan: null, error: '' } : null
        render()
        if (id) {
          try {
            const plan = await api.deletePlan({ modelId: id })
            if (deletePlanFor?.id === id) deletePlanFor = { id, plan, error: '' }
          } catch (err) {
            if (deletePlanFor?.id === id) deletePlanFor = { id, plan: null, error: err instanceof Error ? err.message : 'purr could not check this model' }
          }
          render()
        }
        return
      }
      case 'delete-model-no': confirmDelete = null; deletePlanFor = null; render(); return
      case 'delete-model-yes': {
        const m = models.find((x) => x.id === modelId)
        confirmDelete = null
        if (!m || !modelId) return
        try {
          const removed = await api.remove({ modelId })
          deps.toast(removed ? `${m.label} deleted from disk` : (m.removeNote ?? 'The model was not found'), removed ? '✓' : '!')
          // owner 2026-12-17: a deleted model is no longer the engine's default
          const defaults = deps.getSettings().engineDefaultModel ?? {}
          if (removed && defaults[m.engine] === modelId) {
            const next = { ...defaults }
            delete next[m.engine]
            await deps.persist({ engineDefaultModel: next }, `${ENGINE_LABELS[m.engine]} starts with the last model used`)
          }
        } catch (err) {
          deps.toast(err instanceof Error ? err.message : 'The model could not be removed', '!')
        }
        await refreshEngineStatus()
        await loadData()
        return
      }
      case 'apply-tip':
        if (engineId) {
          tipApplying = true
          render()
          await autoTune(engineId)
          tipApplying = false
          render()
        }
        return
      case 'install-rec': {
        const rec = recs[Number(el.getAttribute('data-rec'))]
        if (rec) startPlan(rec)
        return
      }
      case 'install-retry':
        if (install) {
          if (install.state === 'not-ready') {
            const startIdx = install.plan.findIndex((p) => p.kind === 'start-engine')
            install.index = (startIdx >= 0 ? startIdx : install.plan.length - 1) - 1
          } else {
            install.index -= 1
          }
          advancePlan()
        }
        return
      case 'install-back': install = null; render(); return
      case 'install-done': install = null; openPage('main'); void loadData(); return
      case 'task-cancel': {
        const id = el.getAttribute('data-task')
        if (id) await api.cancel({ taskId: id })
        return
      }
      case 'task-retry': {
        const id = el.getAttribute('data-task')
        if (id) await api.cancel({ taskId: id })
        if (install && install.task?.taskId === id) {
          install.index -= 1
          advancePlan()
        }
        return
      }
      case 'connect-engine':
        if (engineId) {
          const m = modelOfEngine(engineId)
          openPage('main')
          await startManaged(engineId, m?.id ?? null)
          ensureTicker()
          render()
        }
        return
      case 'toggle-existing': existingOpen = !existingOpen; render(); return
      case 'use-existing':
        if (engineId) {
          const res = await api.pickEngineBinary({ engine: engineId })
          if (res.picked) {
            deps.toast(res.ok ? `${ENGINE_LABELS[engineId]} found: ${res.message}` : res.message, res.ok ? '✓' : '!')
            await loadData()
          }
        }
        return
      case 'cfg-save':
      case 'cfg-reset':
        if (engineId && modelId) await saveModelTuning(engineId as EngineId, modelId, act === 'cfg-reset')
        return
      case 'engine-install':
        if (engineId) await runEngineTask('install-engine', engineId, `Installing ${ENGINE_LABELS[engineId]}`, () => api.install({ engine: engineId }))
        return
      case 'engine-update':
        if (engineId) await runEngineTask('install-engine', engineId, `Updating ${ENGINE_LABELS[engineId]}`, () => api.install({ engine: engineId }))
        return
      case 'engine-remove': removeEngineAsk = true; render(); return
      case 'engine-remove-no': removeEngineAsk = false; render(); return
      case 'engine-remove-yes':
        if (engineId) {
          removeEngineAsk = false
          const removed = await api.remove({ engine: engineId })
          deps.toast(removed ? `${ENGINE_LABELS[engineId]} removed` : `${ENGINE_LABELS[engineId]} was not installed by purr`, removed ? '✓' : '!')
          await loadData()
          openPage('main')
        }
        return
      case 'apply-tune':
        if (engineId) await applyFindingTune(engineId, el.getAttribute('data-kind') ?? '')
        return
      case 'auto-tune':
      case 'apply-optimize':
        if (engineId) await autoTune(engineId)
        return
      case 'copy-step': {
        const text = el.getAttribute('data-copy') ?? ''
        try {
          await navigator.clipboard.writeText(text)
          el.textContent = 'Copied'
          window.setTimeout(() => { el.textContent = 'Copy' }, 1200)
        } catch {
          deps.toast('The step could not be copied', '!')
        }
        return
      }
      case 'vllm-start': {
        const repo = vllmModel.trim()
        if (!isHfRepoId(repo)) {
          deps.toast('Enter a Hugging Face model as owner/name (for example Qwen/Qwen3-8B)', '!')
          return
        }
        await startManaged('vllm', repo)
        ensureTicker()
        render()
        return
      }
      case 'choose-folder': {
        const dir = await window.purr.fs.pickFolder()
        if (!dir) return
        await deps.persist({ modelsDir: dir }, 'Models folder updated')
        await loadData()
        return
      }
      case 'hf-save': {
        const input = document.querySelector<HTMLInputElement>('#setupHfToken')
        const token = input?.value.trim() ?? ''
        if (input) input.value = ''
        if (!token) {
          deps.toast('Enter a Hugging Face token first', '!')
          return
        }
        await deps.persist({ hfToken: token }, 'Hugging Face token saved')
        hfReplacing = false
        renderAdvancedSetup()
        return
      }
      case 'hf-replace': hfReplacing = true; renderAdvancedSetup(); document.querySelector<HTMLInputElement>('#setupHfToken')?.focus(); return
      case 'hf-cancel': hfReplacing = false; renderAdvancedSetup(); return
      case 'hf-remove':
        await deps.persist({ clearHfToken: true }, 'Hugging Face token removed')
        hfReplacing = false
        renderAdvancedSetup()
        return
      case 'custom-go': await startCustomDownload(); return
    }
  } catch (err) {
    deps.toast(err instanceof Error ? err.message : 'The action failed', '!')
  }
}

async function onChange(ev: Event): Promise<void> {
  const el = ev.target as HTMLElement
  if (!(el.closest('#aiMain') || el.closest('#aiPage') || el.closest('#aiAdvSetup'))) return
  const act = el.getAttribute('data-act')
  if (act === 'default-model') {
    // owner 2026-12-17: the model the engine starts with
    const id = el.getAttribute('data-engine') as EngineId
    const value = (el as HTMLSelectElement).value
    const cur = deps.getSettings().engineDefaultModel ?? {}
    const next = { ...cur }
    if (value) next[id] = value
    else delete next[id]
    const label = models.find((m) => m.id === value)?.label ?? value
    await deps.persist({ engineDefaultModel: next }, value ? `${ENGINE_LABELS[id]} starts with ${label}` : `${ENGINE_LABELS[id]} starts with the last model used`)
    render()
    return
  }
  if (act === 'engine-switch') {
    // kept for the switch's tests; the card shows Start / Stop / Restart now
    const id = el.getAttribute('data-engine') as EngineId
    const box = el as HTMLInputElement
    if (box.checked) {
      const m = modelOfEngine(id)
      await startManaged(id, m?.id ?? null)
      ensureTicker()
    } else {
      const stopped = await stopEngine(id)
      deps.toast(stopped ? `${ENGINE_LABELS[id]} stopped` : foreignStopToast(id))
    }
    await loadData()
    return
  }
  if (act === 'autostart') {
    const id = el.getAttribute('data-engine') as EngineId
    const onNow = (el as HTMLInputElement).checked
    const map = { ...(deps.getSettings().engineStartOnOpen ?? {}) }
    if (onNow) delete map[id]
    else map[id] = false
    await deps.persist({ engineStartOnOpen: map }, onNow ? `${ENGINE_LABELS[id]} starts when purr opens` : `${ENGINE_LABELS[id]} stays off when purr opens`)
    render()
    return
  }
  if (act === 'keep-running') {
    const on = (el as HTMLInputElement).checked
    await deps.persist({ keepEnginesRunning: on }, on ? 'Engines will keep running after purr quits' : 'Engines will stop when purr quits')
    return
  }
  if (act === 'custom-kind') {
    customKind = (el as HTMLSelectElement).value === 'hf' ? 'hf' : 'ollama'
    // the fields follow in place (a re-render would swap the dropdown root
    // the user is working with)
    showCustomFields()
    return
  }
  if (el.matches('[data-cfg-key]')) cfgDraft[el.getAttribute('data-cfg-key') ?? ''] = (el as HTMLInputElement).value
}

function onInput(ev: Event): void {
  const el = ev.target as HTMLElement
  if (el.id === 'aiModelSearch') {
    query = (el as HTMLInputElement).value
    scheduleSearch()
    // the usable rows filter at once; the catalog results follow
    render()
    return
  }
  if (el.matches('[data-cfg-key]')) {
    cfgDraft[el.getAttribute('data-cfg-key') ?? ''] = (el as HTMLInputElement).value
    return
  }
  if (el.id === 'setupVllmModel') vllmModel = (el as HTMLInputElement).value
  if (el.id === 'setupCustomTag') customTag = (el as HTMLInputElement).value
  if (el.id === 'setupCustomRepo') customRepo = (el as HTMLInputElement).value
  if (el.id === 'setupCustomFile') customFile = (el as HTMLInputElement).value
}

/* ============================================================ public */

/** The settings opened (or the AI section was shown): fresh data. */
export function onOpen(): void {
  ensureListening()
  if (!install || install.state === 'ready') {
    if (install?.state === 'ready') install = null
  }
  render()
  void loadData()
}

/** Back to the AI main page (the nav's AI, a wizard close). */
export function showMain(): void {
  if (page !== 'main' && !(page === 'addEngine' && install && install.state === 'running')) page = 'main'
  render()
}

export function syncAiPages(): void {
  syncPages()
  if (!wizardOpen()) render()
}

/** Opens the Optimize page of an engine (the footer's Optimize hint). */
export function openOptimizeFor(id: string | null): void {
  if (id) openPage('optimize', id)
  else openPage('main')
}

export function initAiSection(d: AiDeps): void {
  deps = d
  const host = document.querySelector<HTMLElement>('[data-section-panel="ai"]')
  host?.addEventListener('click', (ev) => { void onClick(ev) })
  host?.addEventListener('change', (ev) => { void onChange(ev) })
  host?.addEventListener('input', onInput)
  host?.addEventListener('keydown', (ev) => {
    const t = ev.target as HTMLElement
    if ((ev as KeyboardEvent).key === 'Enter' && t.id === 'setupHfToken') { ev.preventDefault(); (document.querySelector('#setupHfTokenSave') as HTMLElement | null)?.click() }
  })
  // owner 2026-12-17: the load-conflict confirm lives at body level, like the
  // other modals; Cancel, the backdrop and Escape all leave it alone
  document.getElementById('btnModelLoadCancel')?.addEventListener('click', closeModelLoadModal)
  document.getElementById('btnModelLoadOk')?.addEventListener('click', () => { void confirmModelLoad() })
  document.getElementById('modelLoadModal')?.addEventListener('click', (ev) => {
    if (ev.target === document.getElementById('modelLoadModal')) closeModelLoadModal()
  })
  // owner 2026-12-17: the confirm opens over the settings modal, so its Escape
  // is consumed here (capture phase, before the settings modal's own ladder):
  // one Escape closes the confirm and leaves the settings modal open
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return
    if (!document.getElementById('modelLoadModal')?.classList.contains('open')) return
    ev.stopPropagation()
    closeModelLoadModal()
  }, true)
  // the engine state moved (a probe, a start's progress): the open page follows
  let wasBusy = false
  on('engine:rendered', () => {
    const busy = busyStart() !== null
    // a start ended (running or failed): the engines and models are read again
    if (wasBusy && !busy && deps.isOpen()) void loadData()
    wasBusy = busy
    if (!deps.isOpen()) return
    if (busy) ensureTicker()
    if (page === 'main' || page === 'models') renderLive()
  })
}

/** For the tests and the screenshots: the AI page shown now. */
export function aiPageNow(): string {
  return wizardOpen() ? 'provider' : page
}
