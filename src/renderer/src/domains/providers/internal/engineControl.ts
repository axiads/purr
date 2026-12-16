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
     popover (#modelPop) carries the controls at the top (#engineCtl):
     Start / Stop / Restart, Show log (the engine's last lines, live,
     copyable), the model it serves, and on a failure the reason in plain
     words (shared/engineFailure.ts, computed in main) with Retry and
     Open setup.
   Existing classes only (.pop-lab, .m-badge, .act, .codebox, .mono). */
import type { EngineId, SetupProgress } from '../../../../../shared/contracts/types'
import {
  REMOTE_RETRY_DELAYS_MS, bootDecision, statusFromStage, statusWords, type EngineCtlStatus,
} from '../../../../../shared/engineBoot'
import { api, settings, $, esc } from '../../../shell'
import { ENGINE_LABELS } from '../../../setupPlan'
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
  logOpen: boolean
}

const ctl: CtlState = { engine: null, modelId: null, status: null, reason: '', taskId: '', remoteName: '', logOpen: false }
let logTimer: number | null = null
let listening = false
let lastSig = ''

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
  const busy = st === 'starting' || st === 'loading'
  return { text: `${ENGINE_LABELS[id]} · ${statusWords(st)}`, state: busy ? 'starting' : 'offline' }
}

function ensureListening(): void {
  if (listening) return
  listening = true
  api.setup.onProgress((p: SetupProgress) => {
    if (!ctl.taskId || p.taskId !== ctl.taskId) return
    if (p.phase === 'done') {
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
  ctl.modelId = modelId !== undefined ? modelId : (ctl.modelId ?? (m?.engine === target ? m.modelId : null))
  ctl.status = 'starting'
  ctl.reason = ''
  ctl.remoteName = ''
  ensureListening()
  renderAllCtl()
  try {
    const r = await api.setup.start({ engine: target, ...(ctl.modelId ? { modelId: ctl.modelId } : {}) })
    ctl.taskId = r.taskId
  } catch (e) {
    ctl.status = 'failed'
    ctl.reason = e instanceof Error ? e.message : 'The engine did not start.'
    renderAllCtl()
  }
}

export async function stopManaged(): Promise<void> {
  const id = ctl.engine ?? managed()?.engine
  if (!id) return
  ctl.engine = id
  try {
    await api.setup.stop({ engine: id })
  } catch { /* the state below still says stopped */ }
  ctl.status = 'stopped'
  ctl.reason = ''
  await refreshEngineStatus()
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
  })
  if (d.kind === 'wizard') openWizard()
  else if (d.kind === 'autostart') await startManaged(d.engine, d.modelId)
  else if (d.kind === 'remote-offline') await retryRemote(d.name)
}

async function refreshLog(): Promise<void> {
  const id = ctl.engine ?? managed()?.engine
  const box = document.querySelector<HTMLElement>('#engineCtlLog')
  if (!id || !box || !ctl.logOpen) return
  try {
    const lines = await api.setup.engineLog({ engine: id })
    const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 4
    box.textContent = lines.length ? lines.join('\n') : 'No output yet.'
    if (atEnd) box.scrollTop = box.scrollHeight
  } catch { /* the next tick tries again */ }
}

function setLogOpen(open: boolean): void {
  ctl.logOpen = open
  if (logTimer !== null) {
    window.clearInterval(logTimer)
    logTimer = null
  }
  if (open) {
    void refreshLog()
    // live while it is open
    logTimer = window.setInterval(() => void refreshLog(), 1000)
  }
  renderEngineCtl()
}

/** The controls block at the top of the model popover. */
export function renderEngineCtl(): void {
  const host = document.querySelector<HTMLElement>('#engineCtl')
  if (!host) return
  const st = ctlStatus()
  if (st === null) {
    host.style.display = 'none'
    host.innerHTML = ''
    return
  }
  host.style.display = ''
  // re-rendered on every probe: unchanged state keeps the DOM (and a log
  // selection being copied) as it is
  const sig = JSON.stringify([st, ctl.reason, ctl.remoteName, ctl.logOpen, ctl.engine, engine.selected, engine.selectedProvider])
  if (sig === lastSig && host.childElementCount > 0) return
  lastSig = sig
  const btn = (id: string, label: string) =>
    `<button class="act" id="${id}" style="padding:2px 8px;font-size:10.5px;">${esc(label)}</button>`
  if (st === 'unreachable') {
    host.innerHTML = `
      <div class="pop-lab"><span>connection</span></div>
      <div style="font-size:12px;color:var(--text);margin-bottom:6px;" id="engineCtlState" data-state="unreachable">Can't reach ${esc(ctl.remoteName)}</div>
      <div style="font-size:11px;color:var(--text-3);margin-bottom:6px;">purr tried a few times. Check that the server is on and reachable, then Retry.</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">${btn('engineCtlRetryRemote', 'Retry')}</div>`
    $('#engineCtlRetryRemote').addEventListener('click', () => {
      const name = ctl.remoteName
      ctl.remoteName = ''
      void refreshEngineStatus().then(() => { if (!engine.online) { ctl.remoteName = name; renderAllCtl() } })
    })
    return
  }
  const id = (ctl.engine ?? managed()?.engine) as EngineId
  const busy = st === 'starting' || st === 'loading'
  const model = engine.selectedProvider === `purr:${id}` && engine.selected ? engine.selected : (ctl.modelId ?? managed()?.modelId ?? '')
  const buttons: string[] = []
  if (st === 'failed') buttons.push(btn('engineCtlRetry', 'Retry'))
  if (st === 'stopped') buttons.push(btn('engineCtlStart', 'Start'))
  if (st === 'running' || busy) buttons.push(btn('engineCtlStop', 'Stop'))
  if (st === 'running') buttons.push(btn('engineCtlRestart', 'Restart'))
  buttons.push(btn('engineCtlLogBtn', ctl.logOpen ? 'Hide log' : 'Show log'))
  if (st === 'failed') buttons.push(btn('engineCtlSetup', 'Open setup'))
  const dot = st === 'running' ? 'var(--ok)' : busy ? 'var(--warn)' : 'var(--bad)'
  host.innerHTML = `
    <div class="pop-lab"><span>local server</span></div>
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
      <span style="width:6px;height:6px;border-radius:50%;background:${dot};flex:none;"></span>
      <span style="font-size:12px;color:var(--text);flex:1;">${esc(ENGINE_LABELS[id])}</span>
      <span class="m-badge" id="engineCtlState" data-state="${st}">${esc(statusWords(st))}</span>
    </div>
    ${model ? `<div class="mono" id="engineCtlModel" style="font-size:10.5px;color:var(--text-3);margin-bottom:4px;">${esc(model)}</div>` : ''}
    ${st === 'failed' && ctl.reason ? `<div id="engineCtlReason" style="font-size:11px;color:var(--text-2);margin-bottom:6px;">${esc(ctl.reason)}</div>` : ''}
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">${buttons.join('')}</div>
    ${ctl.logOpen ? `<div class="codebox" id="engineCtlLog" style="margin:0 0 6px;max-height:160px;overflow:auto;white-space:pre-wrap;user-select:text;font-size:10.5px;"></div>
    <div style="margin-bottom:8px;">${btn('engineCtlCopy', 'Copy log')}</div>` : ''}`
  const on = (sel: string, fn: () => void) => document.querySelector(sel)?.addEventListener('click', (ev) => { ev.stopPropagation(); fn() })
  on('#engineCtlRetry', () => void startManaged())
  on('#engineCtlStart', () => void startManaged())
  on('#engineCtlStop', () => void stopManaged())
  on('#engineCtlRestart', () => void restartManaged())
  on('#engineCtlLogBtn', () => setLogOpen(!ctl.logOpen))
  on('#engineCtlSetup', () => setupViewRef?.openManager())
  on('#engineCtlCopy', () => {
    const text = document.querySelector('#engineCtlLog')?.textContent ?? ''
    void navigator.clipboard?.writeText(text)
  })
  if (ctl.logOpen) void refreshLog()
}
