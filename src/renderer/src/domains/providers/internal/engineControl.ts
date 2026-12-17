/* providers: row 69 - the local server controls of the main window and the
   launch decision.
   - At launch (after the boot probe): shared/engineBoot.ts decides. A local
     engine purr started for the active connection (Settings.managedEngine)
     that is not answering is started again with visible feedback; a saved
     connection that is offline is probed again a few times, then shows
     "Can't reach <name>" with Retry; the first-run wizard opens only with
     nothing saved and no finished setup.
   - The model pill names the managed engine's state in plain words
     (Running, Starting..., Loading model..., Stopped, Failed) and its
     controls (owner 2026-12-17: no longer in the model popover, only on the
     engine card of Settings > AI):
     Start / Stop / Restart, Show log (the engine's last lines, live,
     copyable), the model it serves, and on a failure the reason in plain
     words (shared/engineFailure.ts, computed in main) with Retry and
     Open setup.
   Existing classes only (.pop-lab, .m-badge, .act, .codebox, .mono). */
import type { EngineId, SetupProgress } from '../../../../../shared/contracts/types'
import {
  REMOTE_RETRY_DELAYS_MS, bootDecision, engineStateApplies, engineStartsOnOpen, statusFromStage, statusWords, type EngineCtlStatus,
} from '../../../../../shared/engineBoot'
import { settings, $, esc, toast } from '../../../shell'
import { ENGINE_LABELS } from '../../../setupPlan'
import { setupApi } from '../../../backendSeams'
import { engine, setupViewRef } from './state'
import { refreshEngineStatus, selectStartedEngine } from './engine'
import { renderEngine } from './footer'

interface CtlState {
  engine: EngineId | null
  modelId: string | null
  /** null = follow the probe (running when the engine's endpoint answers) */
  status: EngineCtlStatus | null
  reason: string
  taskId: string
  remoteName: string
}

const ctl: CtlState = { engine: null, modelId: null, status: null, reason: '', taskId: '', remoteName: '' }
let logTimer: number | null = null
/** the onProgress functions already subscribed to (the real one, or a test
    fake laid over it in the hidden test mode only) */
const listeningTo = new WeakSet<object>()

/** Row 83: what the start in flight shows (the loading bar of the model row
    and of the Now using card, the chat's opening banner): the percent when
    the engine prints one, the stage, the start time, and the warm-up speed
    each engine measured in this app session. */
interface CtlProgress {
  pct: number | null
  stage: string
  startedAt: number
  /** the model shown before this start (a switch says "Switching to") */
  previous: string | null
}
const progress: CtlProgress = { pct: null, stage: '', startedAt: 0, previous: null }
const measured = new Map<EngineId, number>()

export function ctlProgress(): { engine: EngineId | null; modelId: string | null; status: EngineCtlStatus | null; pct: number | null; stage: string; startedAt: number; previous: string | null } {
  return { engine: ctlEngine(), modelId: ctl.modelId ?? managed()?.modelId ?? null, status: ctlStatus(), ...progress }
}

/** The warm-up speed an engine measured after its last start in this app
    session (tok/s), or null. */
export function measuredSpeed(id: EngineId): number | null {
  return measured.get(id) ?? null
}

/** Row 83: notes a warm-up speed seen elsewhere (the AI section's install). */
export function noteMeasuredSpeed(id: EngineId, tokS: number): void {
  if (Number.isFinite(tokS) && tokS > 0) measured.set(id, tokS)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function managed(): { engine: EngineId; modelId: string | null } | null {
  return settings.managedEngine ?? null
}

function endpointOnline(id: EngineId): boolean {
  return engine.providers.some((p) => p.id === `purr:${id}` && p.online !== false)
}

/** The managed engine's state as shown now. */
export function ctlStatus(): EngineCtlStatus | null {
  if (ctl.remoteName && !engine.online) return 'unreachable'
  const m = managed()
  const id = ctl.engine ?? m?.engine ?? null
  if (!id) return null
  if (ctl.status === 'starting' || ctl.status === 'loading' || ctl.status === 'failed') return ctl.status
  if (endpointOnline(id)) return 'running'
  return ctl.status ?? 'stopped'
}

/** For the footer pill: the managed engine's words while it is not running
    (null = let the normal pill show). */
export function ctlPill(): { text: string; state: 'offline' | 'starting' } | null {
  const st = ctlStatus()
  if (st === null || st === 'running') return null
  if (st === 'unreachable') return { text: `Can't reach ${ctl.remoteName}`, state: 'offline' }
  const id = ctl.engine ?? managed()?.engine
  if (!id) return null
  // another connection is selected: the pill shows that one, not this engine
  if (!engineStateApplies(engine.selectedProvider, id)) return null
  const busy = st === 'starting' || st === 'loading'
  return { text: `${ENGINE_LABELS[id]} · ${statusWords(st)}`, state: busy ? 'starting' : 'offline' }
}

function ensureListening(): void {
  const on = setupApi().onProgress
  if (listeningTo.has(on)) return
  listeningTo.add(on)
  on((p: SetupProgress) => {
    if (!ctl.taskId || p.taskId !== ctl.taskId) return
    if (typeof p.percent === 'number') progress.pct = Math.max(0, Math.min(100, p.percent))
    else if (typeof p.bytesDone === 'number' && typeof p.bytesTotal === 'number' && p.bytesTotal > 0) progress.pct = Math.max(0, Math.min(100, (p.bytesDone / p.bytesTotal) * 100))
    if (p.stage) progress.stage = p.stage
    if (p.phase === 'done') {
      const speed = /warm-up ([\d.]+) tok\/s/.exec(p.message ?? '')?.[1]
      if (speed && ctl.engine) noteMeasuredSpeed(ctl.engine, Number(speed))
      ctl.taskId = ''
      ctl.status = 'running'
      ctl.reason = ''
      const id = ctl.engine
      if (id) void selectStartedEngine(id).then(() => renderAllCtl())
    } else if (p.phase === 'error' || p.phase === 'cancelled') {
      ctl.taskId = ''
      ctl.status = 'failed'
      ctl.reason = p.reason ?? p.message ?? 'The engine did not start.'
      renderAllCtl()
      void refreshLog()
    } else {
      ctl.status = statusFromStage(p.stage, ctl.status === 'loading' ? 'loading' : 'starting')
      renderAllCtl()
    }
  })
}

function renderAllCtl(): void {
  renderEngine()
}

/** Start (or Retry) the managed engine, with the pill and popover following. */
export async function startManaged(id?: EngineId, modelId?: string | null): Promise<void> {
  const m = managed()
  const target = id ?? ctl.engine ?? m?.engine ?? null
  if (!target) return
  ctl.engine = target
  // owner 2026-12-17: the engine's default model (its Settings page) wins
  // over the last one started when no model is named
  const chosen = settings.engineDefaultModel?.[target] ?? null
  ctl.modelId = modelId !== undefined ? modelId : (chosen ?? ctl.modelId ?? (m?.engine === target ? m.modelId : null))
  ctl.status = 'starting'
  ctl.reason = ''
  ctl.remoteName = ''
  progress.pct = null
  progress.stage = ''
  progress.startedAt = Date.now()
  progress.previous = engine.selected
  ensureListening()
  renderAllCtl()
  try {
    const r = await setupApi().start({ engine: target, ...(ctl.modelId ? { modelId: ctl.modelId } : {}) })
    ctl.taskId = r.taskId
  } catch (e) {
    ctl.status = 'failed'
    ctl.reason = e instanceof Error ? e.message : 'The engine did not start.'
    renderAllCtl()
  }
}

/** Row 87 item 1: the toast a false stop result shows. Strata by the row's
    exact wording; any other engine by the pattern the AI section already
    used for the same case. */
export function foreignStopToast(id: EngineId | null): string {
  if (id === 'strata') return 'Strata was not started by purr; stop it where it was started'
  return `${id ? ENGINE_LABELS[id] : 'The engine'} was not started by purr`
}

/** Row 87 item 1: stops the managed engine through setup:stop and reports
    the result - a false one (the engine was not started by purr: e.g. a
    Strata an earlier purr session started and this one does not own) leaves
    the state alone, and the callers toast foreignStopToast(id). */
export async function stopManaged(): Promise<boolean> {
  const id = ctl.engine ?? managed()?.engine
  if (!id) return false
  ctl.engine = id
  let stopped = true
  try {
    stopped = await setupApi().stop({ engine: id })
  } catch { stopped = false }
  if (stopped) {
    ctl.status = 'stopped'
    ctl.reason = ''
  }
  await refreshEngineStatus()
  return stopped
}

/** Row 83: the engine card's Off switch - the managed engine through the
    server controls, any other engine purr started through setup:stop.
    Row 87 item 1: the managed engine's result is stopManaged's own. */
export async function stopEngine(id: EngineId): Promise<boolean> {
  if (ctlEngine() === id) {
    return stopManaged()
  }
  let stopped = false
  try {
    stopped = await setupApi().stop({ engine: id })
  } catch { /* the probe below says what is running */ }
  await refreshEngineStatus()
  return stopped
}

export async function restartManaged(): Promise<void> {
  await stopManaged()
  await startManaged()
}

/** Probe again after short pauses before a saved connection counts as offline. */
async function retryRemote(name: string): Promise<void> {
  ctl.remoteName = ''
  for (const d of REMOTE_RETRY_DELAYS_MS) {
    await sleep(d)
    await refreshEngineStatus()
    if (engine.online) return
  }
  ctl.remoteName = name
  renderAllCtl()
}

/** Row 69: the launch decision, after the boot probe answered. */
export async function bootEngines(openWizard: () => void): Promise<void> {
  const d = bootDecision({
    probeOnline: engine.online,
    onlineProviderIds: engine.providers.filter((p) => p.online !== false).map((p) => p.id),
    endpoints: settings.endpoints.map((e) => ({ id: e.id, label: e.label })),
    managedEngine: managed(),
    setupCompleted: settings.setupCompleted === true,
    setupDismissed: settings.setupDismissed === true,
    // row 84: 'Start <engine> when purr opens' (default on)
    managedStartOnOpen: (() => { const m = managed(); return m ? engineStartsOnOpen(settings.engineStartOnOpen, m.engine) : true })(),
  })
  if (d.kind === 'wizard') openWizard()
  else if (d.kind === 'autostart') await startManaged(d.engine, d.modelId)
  else if (d.kind === 'remote-offline') await retryRemote(d.name)
}

/* row 82: the same controls block (state words, Start / Stop / Restart,
   Show log) is rendered into several hosts - the model popover (#engineCtl,
   prefix 'engineCtl'), the managed connection's card in Settings >
   Connections - from this one implementation; each host has its own id
   prefix and its own Show log state. */
const ctlHosts = new Map<string, HTMLElement>()
const logOpenFor = new Set<string>()
const hostSigs = new Map<string, string>()

/** The engine the controls act on (the managed one, or the one being started). */
export function ctlEngine(): EngineId | null {
  return ctl.engine ?? managed()?.engine ?? null
}

async function refreshLog(): Promise<void> {
  const id = ctlEngine()
  if (!id || logOpenFor.size === 0) return
  let lines: string[]
  try {
    lines = await setupApi().engineLog({ engine: id })
  } catch {
    return // the next tick tries again
  }
  for (const prefix of logOpenFor) {
    const box = document.querySelector<HTMLElement>(`#${prefix}Log`)
    if (!box) continue
    const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 4
    box.textContent = lines.length ? lines.join('\n') : 'No output yet.'
    if (atEnd) box.scrollTop = box.scrollHeight
  }
}

function setLogOpen(prefix: string, open: boolean): void {
  if (open) logOpenFor.add(prefix)
  else logOpenFor.delete(prefix)
  if (logTimer !== null) {
    window.clearInterval(logTimer)
    logTimer = null
  }
  if (logOpenFor.size > 0) {
    void refreshLog()
    // live while one is open
    logTimer = window.setInterval(() => void refreshLog(), 1000)
  }
  rerenderHost(prefix)
}

function rerenderHost(prefix: string): void {
  if (prefix === 'engineCtl') { renderEngineCtl(); return }
  const host = ctlHosts.get(prefix)
  if (host) renderCtlInto(host, prefix)
}

/** Row 82: the controls of the managed engine inside a host element (the
    connection card); the same block the model popover shows. The host is
    remembered and re-rendered when the state changes. */
export function renderCtlInto(host: HTMLElement, prefix: string): void {
  ctlHosts.set(prefix, host)
  renderCtlBlock(host, prefix, true)
}

/** The controls block at the top of the model popover. */
export function renderEngineCtl(): void {
  const host = document.querySelector<HTMLElement>('#engineCtl')
  if (host) renderCtlBlock(host, 'engineCtl', false)
  // the other hosts follow the same state
  for (const [prefix, h] of ctlHosts) {
    if (!h.isConnected) { ctlHosts.delete(prefix); logOpenFor.delete(prefix); continue }
    renderCtlBlock(h, prefix, true)
  }
}

function renderCtlBlock(host: HTMLElement, p: string, compact: boolean): void {
  const st = ctlStatus()
  if (st === null || (compact && st === 'unreachable')) {
    host.style.display = 'none'
    host.innerHTML = ''
    hostSigs.delete(p)
    return
  }
  host.style.display = ''
  const logOpen = logOpenFor.has(p)
  // re-rendered on every probe: unchanged state keeps the DOM (and a log
  // selection being copied) as it is
  const sig = JSON.stringify([st, ctl.reason, ctl.remoteName, logOpen, ctl.engine, engine.selected, engine.selectedProvider])
  if (sig === hostSigs.get(p) && host.childElementCount > 0) return
  hostSigs.set(p, sig)
  const btn = (id: string, label: string) =>
    `<button class="act" id="${p}${id}" style="padding:2px 8px;font-size:10.5px;">${esc(label)}</button>`
  const on = (id: string, fn: () => void) => host.querySelector(`#${p}${id}`)?.addEventListener('click', (ev) => { ev.stopPropagation(); fn() })
  if (st === 'unreachable') {
    host.innerHTML = `
      <div class="pop-lab"><span>connection</span></div>
      <div style="font-size:12px;color:var(--text);margin-bottom:6px;" id="${p}State" data-state="unreachable">Can't reach ${esc(ctl.remoteName)}</div>
      <div style="font-size:11px;color:var(--text-3);margin-bottom:6px;">purr tried a few times. Check that the server is on and reachable, then Retry.</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">${btn('RetryRemote', 'Retry')}</div>`
    on('RetryRemote', () => {
      const name = ctl.remoteName
      ctl.remoteName = ''
      void refreshEngineStatus().then(() => { if (!engine.online) { ctl.remoteName = name; renderAllCtl() } })
    })
    return
  }
  const id = ctlEngine() as EngineId
  const busy = st === 'starting' || st === 'loading'
  const model = engine.selectedProvider === `purr:${id}` && engine.selected ? engine.selected : (ctl.modelId ?? managed()?.modelId ?? '')
  const buttons: string[] = []
  if (st === 'failed') buttons.push(btn('Retry', 'Retry'))
  if (st === 'stopped') buttons.push(btn('Start', 'Start'))
  if (st === 'running' || busy) buttons.push(btn('Stop', 'Stop'))
  if (st === 'running') buttons.push(btn('Restart', 'Restart'))
  buttons.push(btn('LogBtn', logOpen ? 'Hide log' : 'Show log'))
  if (st === 'failed') buttons.push(btn('Setup', 'Open setup'))
  const dot = st === 'running' ? 'var(--ok)' : busy ? 'var(--warn)' : 'var(--bad)'
  const head = compact
    ? `<div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
      <span style="font-size:11px;color:var(--text-3);flex:1;">Server purr manages</span>
      <span class="m-badge" id="${p}State" data-state="${st}">${esc(statusWords(st))}</span>
    </div>`
    : `<div class="pop-lab"><span>local server</span></div>
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
      <span style="width:6px;height:6px;border-radius:50%;background:${dot};flex:none;"></span>
      <span style="font-size:12px;color:var(--text);flex:1;">${esc(ENGINE_LABELS[id])}</span>
      <span class="m-badge" id="${p}State" data-state="${st}">${esc(statusWords(st))}</span>
    </div>
    ${model ? `<div class="mono" id="${p}Model" style="font-size:10.5px;color:var(--text-3);margin-bottom:4px;">${esc(model)}</div>` : ''}`
  host.innerHTML = `
    ${head}
    ${st === 'failed' && ctl.reason ? `<div id="${p}Reason" style="font-size:11px;color:var(--text-2);margin-bottom:6px;">${esc(ctl.reason)}</div>` : ''}
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">${buttons.join('')}</div>
    ${logOpen ? `<div class="codebox" id="${p}Log" style="margin:0 0 6px;max-height:160px;overflow:auto;white-space:pre-wrap;user-select:text;font-size:10.5px;"></div>
    <div style="margin-bottom:8px;">${btn('Copy', 'Copy log')}</div>` : ''}`
  on('Retry', () => void startManaged())
  on('Start', () => void startManaged())
  // row 87 item 1: a false stop result toasts instead of setting stopped
  on('Stop', () => {
    void stopManaged().then((stopped) => {
      if (!stopped) toast(foreignStopToast(ctlEngine()))
    })
  })
  on('Restart', () => void restartManaged())
  on('LogBtn', () => setLogOpen(p, !logOpenFor.has(p)))
  on('Setup', () => setupViewRef?.openManager())
  on('Copy', () => {
    const text = host.querySelector(`#${p}Log`)?.textContent ?? ''
    void navigator.clipboard?.writeText(text)
  })
  if (logOpen) void refreshLog()
}
