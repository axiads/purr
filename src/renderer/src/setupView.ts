/* ============================================================
   Purr - row 21 (setup design §7): first-run wizard +
   Engines & models manager. One modal (#setupModal), two modes:
   the wizard (three steps: Your machine / Installing / Ready)
   and the manager (opened from #settingsPop).

   Frozen visual language: existing classes and CSS variables
   only (.modal-back/.modal/.m-body/.m-foot, .ep-row/.ep-dot/
   .ep-name, .m-badge, .summary-box, .track, .codebox, .act,
   .set-row/.set-input/.set-select, .mono). All task logic stays
   in main (the setup IPC channels); this file renders them,
   drives setup:install/download/start/stop/remove/cancel and the
   setup:progress push, and persists through settings:set.
   ============================================================ */
import type {
  EngineId, EngineStatus, LocalModelInfo, Recommendation, SetupProbeResult, SetupProgress,
} from '../../shared/contracts/types'
import type { Settings } from '../../shared/settings'
import { engineRowButtons, isExternalEngine, EXTERNAL_TITLE } from '../../shared/engineRow'
import { createDropdown, type DropdownRoot } from './dropdown'
import { ENGINE_LABELS, buildWizardPlan, modelActions, type PlanStep } from './setupPlan'

const api = window.purr

const $ = <T extends HTMLElement = HTMLElement>(s: string, el: ParentNode = document) => el.querySelector(s) as T
const $$ = <T extends HTMLElement = HTMLElement>(s: string, el: ParentNode = document) => [...el.querySelectorAll(s)] as T[]
const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

function fmtEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--'
  const s = Math.round(seconds)
  const mm = Math.floor(s / 60)
  const ss = String(s % 60).padStart(2, '0')
  return `${String(mm).padStart(2, '0')}:${ss}`
}

export interface SetupViewDeps {
  toast(msg: string, icon?: string): void
  getSettings(): Settings
  onSettingsChanged(s: Settings): void
  /**
   * README item (d): after a start task reaches done, main runs the existing
   * provider probe and selects the new endpoint + model; resolves with what
   * was selected (for the wizard's Ready step) or null on failure.
   */
  onEngineStarted(engine: EngineId): Promise<{ label: string; model: string | null } | null>
  /** "I already have a server" opens the endpoints settings popover */
  openEndpointSettings(): void
}

export interface SetupView {
  /**
   * README item (a): the wizard decision happens only after the boot provider
   * probe has answered. Opens the wizard only when no provider is online and
   * setupDismissed is false.
   */
  maybeOpenFirstRunWizard(providerOnline: boolean): void
  /** row 49 part 1: 'Set up a local model' (row 57 part 3) opens the wizard directly */
  openWizard(): void
  openManager(): void
  close(): void
  isOpen(): boolean
}

type Mode = 'wizard' | 'manager'

interface TaskView {
  taskId: string
  kind: SetupProgress['kind']
  engine: EngineId | null
  label: string
  phase: SetupProgress['phase']
  message: string
  bytesDone?: number
  bytesTotal?: number
  speedBps?: number
  lastBytes?: number
  lastAt?: number
  logs: string[]
  el: HTMLElement
  dotEl: HTMLElement
  badgeEl: HTMLElement
  statsEl: HTMLElement
  barEl: HTMLElement
  codeEl: HTMLElement
  cancelBtn: HTMLButtonElement | null
}

/** A claim on an incoming taskId: the row is created before the invoke
    resolves, so the first progress event for the new task claims the slot. */
interface Claim {
  kind: SetupProgress['kind']
  engine: EngineId | null
  label: string
  claimed: boolean
}

export function initSetupView(deps: SetupViewDeps): SetupView {
  const modal = $('#setupModal')
  const titleEl = $('#setupTitle')
  const bodyEl = $('#setupBody')
  const footEl = $('#setupFoot')

  let mode: Mode | null = null
  let step = 1
  let probe: SetupProbeResult | null = null
  let recs: Recommendation[] = []
  let selectedRec: Recommendation | null = null
  let models: LocalModelInfo[] = []
  let plan: PlanStep[] = []
  let planIndex = -1
  let selectedInfo: { label: string; model: string | null } | null = null
  const tasks = new Map<string, TaskView>()
  const claims: Claim[] = []
  // custom download form state: kept so a re-render never eats what was typed
  let customKind: 'ollama' | 'hf' = 'ollama'
  let customTag = ''
  let customRepo = ''
  let customFile = ''
  /** row 59 part 1: the stored Hugging Face token is being replaced (the
      input shows instead of 'Token set'); the token itself never reaches
      the renderer, only hasHfToken */
  let hfReplacing = false

  /* ---------- settings persistence (existing settings:set channel) ---------- */

  async function persist(patch: Partial<Settings>): Promise<boolean> {
    try {
      const current = await api.settings.get()
      const s = await api.settings.set({ ...current, ...patch })
      deps.onSettingsChanged(s)
      return true
    } catch (e) {
      deps.toast(e instanceof Error ? e.message : 'Could not save the setting', '!')
      return false
    }
  }

  /* ---------- modal open/close ---------- */

  function setOpen(next: Mode | null): void {
    mode = next
    if (next) {
      modal.classList.add('open')
      if (next === 'wizard') renderStep1()
      else void renderManager()
    } else {
      modal.classList.remove('open')
      // finished tasks leave the map; unfinished ones keep their state and
      // their rows are re-attached when the modal opens again
      for (const [id, tv] of [...tasks]) {
        if (isTerminal(tv.phase)) tasks.delete(id)
      }
      claims.length = 0
    }
  }

  function isOpen(): boolean {
    return mode !== null
  }

  /* ---------- step 1: Your machine ---------- */

  /** §7.1: hardware as .ep-row lines, the numbers in .mono. */
  function hardwareRows(hw: SetupProbeResult['hardware']): string {
    const val = (s: string): string =>
      `<span class="mono" style="font-size:10.5px;color:var(--text-2);text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:300px;" title="${esc(s)}">${s}</span>`
    const gpus = hw.gpus.length
      ? hw.gpus
          .map((g) => `${g.name} (${g.vramMiB > 0 ? fmtBytes(g.vramMiB * 1024 * 1024) : 'VRAM unknown'}${g.driver ? `, driver ${g.driver}` : ''})`)
          .join(', ')
      : 'No GPU detected'
    const ram = hw.unifiedMiB ? `${fmtBytes(hw.unifiedMiB * 1024 * 1024)} unified` : fmtBytes(hw.totalRamMiB * 1024 * 1024)
    const rows: Array<[string, string]> = [
      ['Platform', `${hw.platform} · ${hw.arch}${hw.glibc ? ` · glibc ${hw.glibc}` : ''}`],
      ['CPU', `${hw.cpuModel} · ${hw.cpuCores} cores`],
      ['RAM', ram],
      ['GPU', gpus],
      ['Disk', `${fmtBytes(hw.freeDiskMiB * 1024 * 1024)} free`],
      ['Models folder', hw.modelsDir],
    ]
    return rows.map(([lab, v]) => `<div class="ep-row"><span class="ep-name">${esc(lab)}</span>${val(esc(v))}</div>`).join('')
  }

  function engineStatusRows(engines: EngineStatus[]): string {
    return engines
      .map((e) => {
        const badge = !e.supported
          ? `<span class="m-badge" title="${esc(e.unsupportedReason ?? 'not supported')}">unsupported</span>`
          : e.running
            ? '<span class="m-badge">running</span>'
            : e.installed === 'purr'
              ? `<span class="m-badge">installed${e.version ? ` · ${esc(e.version)}` : ''}</span>`
              : e.installed === 'system'
                ? '<span class="m-badge">system</span>'
                : '<span class="m-badge">not installed</span>'
        return `<div class="ep-row"><span class="ep-dot${e.running ? ' on' : ''}"></span><span class="ep-name">${esc(ENGINE_LABELS[e.id])}</span>${badge}</div>`
      })
      .join('')
  }

  function renderStep1(): void {
    step = 1
    selectedInfo = null
    titleEl.textContent = 'Get started'
    bodyEl.innerHTML = '<div class="summary-box"><span style="font-size:12px;color:var(--text-2);">Checking this machine…</span></div>'
    footEl.innerHTML = ''
    void (async () => {
      try {
        const [probeResult, recResult, modelList] = await Promise.all([
          api.setup.probe(), api.setup.recommend(), api.setup.models(),
        ])
        if (mode !== 'wizard' || step !== 1) return
        probe = probeResult
        recs = recResult
        models = modelList
        selectedRec = recResult[0] ?? null
        renderStep1Body()
        renderStep1Foot()
      } catch (e) {
        bodyEl.innerHTML = `<div class="summary-box"><span style="font-size:12px;color:var(--text-2);">${esc(e instanceof Error ? e.message : 'Could not check this machine')}</span></div>`
        renderStep1Foot()
      }
    })()
  }

  function renderStep1Body(): void {
    if (!probe) return
    const recCards = recs
      .map((r, i) => {
        const active = selectedRec === r
        return `<div class="summary-box" data-rec="${i}" role="button" tabindex="0" aria-pressed="${active}" style="cursor:pointer;${active ? 'border-color:var(--accent);' : ''}">
          <div style="display:flex;align-items:center;gap:8px;">
            <b style="font-size:12.5px;">${esc(ENGINE_LABELS[r.engine])}</b>
            <span class="m-badge">${esc(r.fit)}</span>
            <span class="mono" style="font-size:10.5px;color:var(--text-3);">${fmtBytes(r.model.sizeBytes)}</span>
          </div>
          <div style="font-size:12px;color:var(--text);margin-top:4px;">${esc(r.model.label)}</div>
          <div style="font-size:11px;color:var(--text-3);margin-top:3px;">${esc(r.reason)}</div>
        </div>`
      })
      .join('')
    bodyEl.innerHTML = `
      ${hardwareRows(probe.hardware)}
      <div class="pop-lab"><span>engines</span></div>
      ${engineStatusRows(probe.engines)}
      <div class="pop-lab" style="margin-top:10px;"><span>recommended for this machine</span></div>
      ${recCards || '<div class="summary-box"><span style="font-size:12px;color:var(--text-2);">No recommendation fits this machine; use the manager to install an engine yourself.</span></div>'}`
    for (const card of $$('[data-rec]', bodyEl)) {
      const pick = (): void => {
        selectedRec = recs[Number(card.getAttribute('data-rec'))] ?? null
        renderStep1Body()
        renderStep1Foot()
      }
      card.addEventListener('click', pick)
      card.addEventListener('keydown', (ev: Event) => {
        const key = (ev as KeyboardEvent).key
        if (key === 'Enter' || key === ' ') { ev.preventDefault(); pick() }
      })
    }
  }

  function renderStep1Foot(): void {
    footEl.innerHTML = ''
    const have = document.createElement('button')
    have.className = 'act'
    have.id = 'setupHaveServer'
    have.textContent = 'I already have a server'
    have.addEventListener('click', (ev: Event) => {
      // §7: opens the endpoints settings; the wizard closes without marking
      // setupDismissed (only Skip does that). stopPropagation: the click would
      // otherwise reach settingsView's outside-click listener and close the
      // popover this handler just opened.
      ev.stopPropagation()
      deps.openEndpointSettings()
      setOpen(null)
    })
    const skip = document.createElement('button')
    skip.className = 'act'
    skip.id = 'setupSkip'
    skip.textContent = 'Skip'
    skip.addEventListener('click', () => {
      // R07: Skip persists setupDismissed, the wizard stays closed after a restart
      void persist({ setupDismissed: true }).then((ok) => {
        if (ok) setOpen(null)
      })
    })
    const install = document.createElement('button')
    install.className = 'act primary'
    install.id = 'setupInstall'
    install.textContent = 'Install'
    install.disabled = !selectedRec
    install.addEventListener('click', () => {
      if (selectedRec) startPlan(selectedRec)
    })
    footEl.append(have, skip, install)
  }

  /* ---------- step 2: Installing ---------- */

  function startPlan(rec: Recommendation): void {
    const status = probe?.engines.find((e) => e.id === rec.engine) ?? null
    plan = buildWizardPlan(rec, status, models)
    planIndex = -1
    step = 2
    titleEl.textContent = 'Installing'
    bodyEl.innerHTML = `
      <div class="pop-lab"><span>installing</span></div>
      <div id="setupTaskArea"></div>`
    footEl.innerHTML = ''
    const cancel = document.createElement('button')
    cancel.className = 'act'
    cancel.id = 'setupCancelTask'
    cancel.textContent = 'Cancel'
    cancel.style.display = 'none'
    cancel.addEventListener('click', () => {
      for (const tv of tasks.values()) {
        if (!isTerminal(tv.phase)) void api.setup.cancel({ taskId: tv.taskId })
      }
    })
    footEl.append(cancel)
    advancePlan()
  }

  function planCancelBtn(): HTMLElement | null {
    return $('#setupCancelTask', footEl)
  }

  function syncPlanCancel(): void {
    const btn = planCancelBtn()
    if (!btn) return
    const running = [...tasks.values()].some((tv) => tv.phase === 'queued' || tv.phase === 'download' || tv.phase === 'verify' || tv.phase === 'extract' || tv.phase === 'install' || tv.phase === 'start')
    btn.style.display = running ? '' : 'none'
  }

  function advancePlan(): void {
    planIndex++
    if (planIndex >= plan.length) {
      void showReady()
      return
    }
    const s = plan[planIndex]
    syncPlanCancel()
    void runStep(s)
  }

  async function runStep(s: PlanStep): Promise<void> {
    const tv = addTaskRow(s.kind, s.engine, s.label)
    try {
      if (s.kind === 'install-engine') {
        const r = await api.setup.install({ engine: s.engine })
        attachTaskId(tv, r.taskId)
      } else if (s.kind === 'download-model') {
        const r = await api.setup.download({ modelId: s.modelId ?? '' })
        attachTaskId(tv, r.taskId)
      } else {
        const r = await api.setup.start({ engine: s.engine, ...(s.modelId ? { modelId: s.modelId } : {}) })
        attachTaskId(tv, r.taskId)
      }
    } catch (e) {
      markTaskError(tv, e instanceof Error ? e.message : 'The task failed')
      syncPlanCancel()
    }
  }

  /** The row exists before the invoke resolves; the first progress event for
      the new taskId claims it (a progress push can beat the invoke reply). */
  function attachTaskId(tv: TaskView, taskId: string): void {
    tv.taskId = taskId
    // the row must be in the map or its progress events find nothing and the
    // row stays on 'queued' forever (the wizard creates rows directly, the
    // manager goes through claims)
    tasks.set(taskId, tv)
    syncPlanCancel()
  }

  function stepFailed(tv: TaskView): void {
    // §8: a failed or cancelled download can be resumed (.part is kept by
    // main); Retry re-runs the same plan step
    const row = tv.el.querySelector('.ep-row')
    if (!row || row.querySelector('[data-retry]')) return
    const retry = document.createElement('button')
    retry.className = 'act'
    retry.setAttribute('data-retry', '')
    retry.textContent = 'Retry'
    retry.style.padding = '2px 8px'
    retry.style.fontSize = '10.5px'
    retry.addEventListener('click', () => {
      retry.remove()
      void runStep(plan[planIndex])
    })
    row.appendChild(retry)
  }

  async function showReady(): Promise<void> {
    step = 3
    titleEl.textContent = 'Ready'
    const s = plan[plan.length - 1]
    // re-probe at the end of the plan: an Ollama plan pulls its model after
    // the start step, so the model list is only complete now
    const engineId = plan.find((p) => p.kind === 'start-engine')?.engine ?? s?.engine
    const info = (engineId ? await deps.onEngineStarted(engineId) : null) ?? selectedInfo
    selectedInfo = info
    bodyEl.innerHTML = `
      <div class="summary-box">
        <ul>
          <li><b>Engine</b> ${esc(engineId ? ENGINE_LABELS[engineId] : 'local engine')}${info?.label ? ` · ${esc(info.label)}` : ''} · running</li>
          <li><b>Model</b> ${info?.model ? `<span class="mono">${esc(info.model)}</span> · selected` : 'selected'}</li>
        </ul>
      </div>
      <div style="font-size:12px;color:var(--text-2);">purr is ready. Send a message any time.</div>`
    footEl.innerHTML = ''
    const start = document.createElement('button')
    start.className = 'act primary'
    start.id = 'setupStartChatting'
    start.textContent = 'Start chatting'
    start.addEventListener('click', () => setOpen(null))
    footEl.append(start)
  }

  /* ---------- task rows ---------- */

  function isTerminal(phase: SetupProgress['phase']): boolean {
    return phase === 'done' || phase === 'error' || phase === 'cancelled'
  }

  function taskArea(): HTMLElement | null {
    if (step === 2) return $('#setupTaskArea', bodyEl)
    if (mode === 'manager') return $('#setupTaskArea', bodyEl)
    return null
  }

  function addTaskRow(kind: SetupProgress['kind'], engine: EngineId | null, label: string): TaskView {
    const el = document.createElement('div')
    el.style.marginBottom = '12px'
    el.innerHTML = `
      <div class="ep-row">
        <span class="ep-dot"></span>
        <span class="ep-name">${esc(label)}</span>
        <span class="m-badge">queued</span>
      </div>
      <div class="track"><div style="width:0%;"></div></div>
      <div class="mono" style="font-size:10.5px;color:var(--text-3);margin-top:4px;"></div>
      <details style="margin-top:4px;"><summary style="cursor:pointer;font-size:11px;color:var(--text-3);">Log</summary><div class="codebox" style="margin:6px 0 0;"></div></details>`
    const dotEl = el.querySelector('.ep-dot') as HTMLElement
    const badgeEl = el.querySelector('.m-badge') as HTMLElement
    const statsEl = el.querySelector('.mono') as HTMLElement
    const barEl = el.querySelector('.track>div') as HTMLElement
    const codeEl = el.querySelector('.codebox') as HTMLElement
    const tv: TaskView = {
      taskId: '', kind, engine, label, phase: 'queued', message: '', logs: [],
      el, dotEl, badgeEl, statsEl, barEl, codeEl, cancelBtn: null,
    }
    dotEl.style.background = 'var(--text-3)'
    const area = taskArea()
    if (area) area.appendChild(el)
    return tv
  }

  function addCancelBtn(tv: TaskView): void {
    if (tv.cancelBtn) return
    const btn = document.createElement('button')
    btn.className = 'act'
    btn.textContent = 'Cancel'
    btn.style.padding = '2px 8px'
    btn.style.fontSize = '10.5px'
    btn.addEventListener('click', () => {
      if (tv.taskId) void api.setup.cancel({ taskId: tv.taskId })
    })
    tv.el.querySelector('.ep-row')?.appendChild(btn)
    tv.cancelBtn = btn
  }

  function noteBytes(tv: TaskView, done: number): void {
    const now = Date.now()
    if (tv.lastBytes !== undefined && tv.lastAt !== undefined && now > tv.lastAt) {
      const inst = Math.max(0, (done - tv.lastBytes) / ((now - tv.lastAt) / 1000))
      tv.speedBps = tv.speedBps === undefined ? inst : tv.speedBps * 0.6 + inst * 0.4
    }
    tv.lastBytes = done
    tv.lastAt = now
  }

  function updateTaskRow(tv: TaskView, p: SetupProgress): void {
    tv.phase = p.phase
    if (p.message) tv.message = p.message
    if (typeof p.bytesDone === 'number') {
      tv.bytesDone = p.bytesDone
      noteBytes(tv, p.bytesDone)
    }
    if (typeof p.bytesTotal === 'number') tv.bytesTotal = p.bytesTotal
    if (p.logLine) {
      tv.logs.push(p.logLine)
      if (tv.logs.length > 200) tv.logs.splice(0, tv.logs.length - 200)
      tv.codeEl.textContent = tv.logs.join('\n')
      tv.codeEl.scrollTop = tv.codeEl.scrollHeight
    }
    tv.badgeEl.textContent = p.phase
    const dotColor =
      p.phase === 'done' ? 'var(--ok)'
      : p.phase === 'error' || p.phase === 'cancelled' ? 'var(--bad)'
      : isTerminal(p.phase) ? 'var(--text-3)'
      : 'var(--accent)'
    tv.dotEl.style.background = dotColor
    // progress bar
    if (tv.bytesTotal && tv.bytesTotal > 0 && tv.bytesDone !== undefined) {
      const pct = Math.max(0, Math.min(100, (tv.bytesDone / tv.bytesTotal) * 100))
      tv.barEl.style.width = `${pct.toFixed(1)}%`
      tv.barEl.classList.toggle('warnfill', pct > 90)
    } else if (isTerminal(p.phase) && p.phase !== 'cancelled') {
      tv.barEl.style.width = '100%'
    }
    // stats line: bytes / total / speed / ETA, or the phase message; an error
    // or a cancel keeps its message visible even after a download had bytes
    const parts: string[] = []
    if ((p.phase === 'error' || p.phase === 'cancelled') && tv.message) parts.push(tv.message)
    if (tv.bytesDone !== undefined) {
      parts.push(fmtBytes(tv.bytesDone) + (tv.bytesTotal ? ` / ${fmtBytes(tv.bytesTotal)}` : ''))
      if (tv.speedBps !== undefined && tv.speedBps > 0) {
        parts.push(`${fmtBytes(tv.speedBps)}/s`)
        if (tv.bytesTotal && tv.bytesTotal > tv.bytesDone) {
          parts.push(`ETA ${fmtEta((tv.bytesTotal - tv.bytesDone) / tv.speedBps)}`)
        }
      }
    }
    if (!parts.length && tv.message) parts.push(tv.message)
    tv.statsEl.textContent = parts.join(' · ')
    // cancel button while running, gone on a terminal phase
    if (!isTerminal(p.phase)) {
      addCancelBtn(tv)
    } else {
      if (tv.cancelBtn) {
        tv.cancelBtn.remove()
        tv.cancelBtn = null
      }
      // §8: an error or a cancelled step in the wizard gets a Retry that
      // re-runs it (a cancelled download resumes from the kept .part)
      if (mode === 'wizard' && step === 2 && planIndex >= 0 && (p.phase === 'error' || p.phase === 'cancelled')) {
        stepFailed(tv)
      }
      // README item (d): a start task that reached done -> re-probe + select
      if (p.phase === 'done' && tv.kind === 'start-engine' && tv.engine) {
        void deps.onEngineStarted(tv.engine).then((info) => {
          selectedInfo = info
          if (mode === 'manager') void refreshManagerData()
          if (mode === 'wizard' && step === 2) advancePlan()
        })
      } else if (p.phase === 'done' && mode === 'wizard' && step === 2 && planIndex >= 0) {
        // the wizard plan moves on when a step finishes; a failed or cancelled
        // step waits for its Retry instead
        advancePlan()
      }
      // a terminal task in the manager refreshes engines + models once
      if (mode === 'manager') void refreshManagerData()
    }
    syncPlanCancel()
  }

  function markTaskError(tv: TaskView, message: string): void {
    tv.phase = 'error'
    tv.message = message
    tv.badgeEl.textContent = 'error'
    tv.dotEl.style.background = 'var(--bad)'
    tv.statsEl.textContent = message
    if (tv.cancelBtn) { tv.cancelBtn.remove(); tv.cancelBtn = null }
    if (mode === 'wizard' && step === 2 && planIndex >= 0) stepFailed(tv)
    syncPlanCancel()
  }

  /* ---------- setup:progress routing ---------- */

  function onProgress(p: SetupProgress): void {
    let tv = tasks.get(p.taskId)
    if (!tv) {
      if (p.phase === 'error') {
        // row 19 F12 / row 21: a crash after the start task is done arrives
        // with a synthetic taskId (crash:<engine>); it gets a toast
        deps.toast(p.message ?? `The ${p.kind.replace(/-/g, ' ')} task failed`, '!')
        return
      }
      if (mode === null) return
      // claim a pending slot: the row was created on click, the taskId had
      // not arrived yet
      const claim = claims.find((c) => !c.claimed && c.kind === p.kind)
      if (!claim) return
      claim.claimed = true
      const area = taskArea()
      if (!area) return
      const created = addTaskRow(p.kind, claim.engine, claim.label)
      created.taskId = p.taskId
      tasks.set(p.taskId, created)
      tv = created
    }
    updateTaskRow(tv, p)
  }

  function claimSlot(kind: SetupProgress['kind'], engine: EngineId | null, label: string): void {
    claims.push({ kind, engine, label, claimed: false })
  }

  /* ---------- manager ---------- */

  async function renderManager(): Promise<void> {
    titleEl.textContent = 'Engines & models'
    bodyEl.innerHTML = `
      <div id="setupTaskArea"></div>
      <div id="setupEngineArea"></div>
      <div id="setupModelArea"></div>
      <div class="pop-lab" style="margin-top:10px;"><span>download a model</span></div>
      <div id="setupCustomArea"></div>
      <div class="pop-lab" style="margin-top:10px;"><span>purr settings</span></div>
      <div id="setupSettingsArea"></div>`
    footEl.innerHTML = ''
    const closeBtn = document.createElement('button')
    closeBtn.className = 'act'
    closeBtn.id = 'setupManagerClose'
    closeBtn.textContent = 'Close'
    closeBtn.addEventListener('click', () => setOpen(null))
    footEl.append(closeBtn)
    // re-attach rows of tasks that outlived a close
    for (const tv of tasks.values()) {
      const area = $('#setupTaskArea', bodyEl)
      if (area) area.appendChild(tv.el)
    }
    renderCustomArea()
    renderSettingsArea()
    await refreshManagerData()
  }

  async function refreshManagerData(): Promise<void> {
    try {
      const [probeResult, modelList] = await Promise.all([api.setup.probe(), api.setup.models()])
      if (mode !== 'manager') return
      probe = probeResult
      models = modelList
      renderManagerDynamic()
    } catch {
      /* a failed refresh keeps the last rendered state */
    }
  }

  function renderManagerDynamic(): void {
    const engineArea = $('#setupEngineArea', bodyEl)
    const modelArea = $('#setupModelArea', bodyEl)
    if (!engineArea || !modelArea || !probe) return
    engineArea.innerHTML = `
      <div class="pop-lab"><span>engines</span></div>
      ${probe.engines.map((e) => engineManagerRow(e)).join('')}
      <div class="pop-lab" style="margin-top:10px;"><span>models</span></div>`
    for (const btn of $$('#setupEngineArea [data-act]', engineArea)) wireManagerButton(btn)
    const engineIds: EngineId[] = ['llamacpp', 'ollama', 'strata', 'basalt', 'vllm']
    modelArea.innerHTML = engineIds
      .map((id) => modelRowsFor(id))
      .filter((s) => s)
      .join('')
    for (const btn of $$('#setupModelArea [data-act]', modelArea)) wireManagerButton(btn)
    // the settings area rendered before the probe arrived: refresh the models
    // folder path now that hardware knows it (a full settings re-render would
    // eat what was typed into the token field)
    const dirBox = bodyEl.querySelector<HTMLElement>('#setupModelsDirBox')
    if (dirBox) {
      dirBox.innerHTML = modelsDirRowHtml()
      wireModelsDirRow(dirBox)
    }
  }

  /** Row 60: the models folder row. A custom folder main never approved
      (settings:set alone, never the picker) is not used: the row shows the
      default folder purr uses instead, the refused path and 'Choose folder',
      which goes through the folder picker (picking approves it). */
  function modelsDirRowHtml(): string {
    const dir = probe?.hardware.modelsDir ?? deps.getSettings().modelsDir ?? ''
    const unapproved = probe?.modelsDirUnapproved ?? ''
    return `
      <div class="ep-row">
        <span class="ep-name">Models folder</span>
        <span class="mono" id="setupModelsDirPath" style="font-size:10.5px;color:var(--text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px;" title="${esc(dir)}">${esc(dir)}</span>
        <button class="act${unapproved ? ' primary' : ''}" id="setupChooseFolder" style="padding:2px 8px;font-size:10.5px;">${unapproved ? 'Choose folder' : 'Choose…'}</button>
      </div>${unapproved ? `
      <div class="set-row" id="setupModelsDirUnapproved" data-path="${esc(unapproved)}" style="font-size:11px;color:var(--warn);overflow-wrap:anywhere;">Not approved: ${esc(unapproved)} was not chosen in purr's folder picker, so downloads go to the folder above. Use Choose folder to pick it.</div>` : ''}`
  }

  function wireModelsDirRow(box: HTMLElement): void {
    $('#setupChooseFolder', box).addEventListener('click', () => {
      void (async () => {
        try {
          // fs:pick-folder: main approves the folder the dialog returns (row 59)
          const dir = await api.fs.pickFolder()
          if (!dir) return
          const ok = await persist({ modelsDir: dir })
          if (ok) {
            deps.toast('Models folder updated')
            await refreshManagerData()
          }
        } catch (e) {
          deps.toast(e instanceof Error ? e.message : 'The folder picker failed', '!')
        }
      })()
    })
  }

  function engineManagerRow(e: EngineStatus): string {
    const label = ENGINE_LABELS[e.id]
    const badges = [
      e.running ? '<span class="m-badge">running</span>' : '',
      // row 34 (C1): answers on its port but not installed by purr and no
      // binary found - external; purr neither installs over it nor stops it
      isExternalEngine(e) ? `<span class="m-badge" title="${esc(EXTERNAL_TITLE)}">external</span>` : '',
      e.installed === 'purr' ? `<span class="m-badge">${esc(e.version ?? 'purr')}</span>` : '',
      e.installed === 'system' ? '<span class="m-badge">system</span>' : '',
      !e.supported ? `<span class="m-badge" title="${esc(e.unsupportedReason ?? '')}">unsupported</span>` : '',
    ].filter(Boolean).join(' ')
    return `<div class="ep-row"><span class="ep-dot${e.running ? ' on' : ''}"></span><span class="ep-name" title="${esc(e.unsupportedReason ?? e.binary ?? '')}">${esc(label)}</span>${badges}${engineRowButtonsHtml(e)}</div>`
  }

  /** row 34 (C1): the state -> buttons table lives in shared/engineRow.ts (the
      unit tests import the same pure function); the disabled llamacpp/basalt
      Start carries no data-act, exactly like before (it is not clickable). */
  function engineRowButtonsHtml(e: EngineStatus): string {
    return engineRowButtons(e).map((b) => {
      const style = 'style="padding:2px 8px;font-size:10.5px;"'
      const title = b.title ? ` title="${esc(b.title)}"` : ''
      if (b.disabled) return `<button class="act" disabled${title} ${style}>${esc(b.label)}</button>`
      return `<button class="act" data-act="${b.act}" data-engine="${e.id}"${title} ${style}>${esc(b.label)}</button>`
    }).join('')
  }

  function modelRowsFor(engineId: EngineId): string {
    const list = models.filter((m) => m.engine === engineId)
    if (!list.length) return ''
    const rows = list
      .map((m) => {
        const size = m.sizeBytes > 0 ? `<span class="m-badge">${fmtBytes(m.sizeBytes)}</span>` : ''
        const state = m.downloaded ? '<span class="m-badge">downloaded</span>' : ''
        const btn = (act: string, text: string): string =>
          `<button class="act" data-act="${act}" data-engine="${engineId}" data-model="${esc(m.id)}" style="padding:2px 8px;font-size:10.5px;">${text}</button>`
        const acts = modelActions(engineId, m).map((a) =>
          a === 'start' ? btn('start-model', 'Start') : a === 'delete' ? btn('delete-model', 'Delete') : btn('download-model', 'Download'))
        return `<div class="ep-row"><span class="ep-name" title="${esc(m.id)}">${esc(m.label)}</span>${size}${state}${acts.join(' ')}</div>`
      })
      .join('')
    return `<div class="pop-lab" style="margin-top:6px;"><span>${esc(ENGINE_LABELS[engineId])}</span></div>${rows}`
  }

  function wireManagerButton(btn: HTMLElement): void {
    const act = btn.getAttribute('data-act')
    const engine = btn.getAttribute('data-engine') as EngineId | null
    const modelId = btn.getAttribute('data-model')
    if (!act) return
    btn.addEventListener('click', () => {
      void (async () => {
        try {
          if (act === 'install' && engine) {
            claimSlot('install-engine', engine, `Install ${ENGINE_LABELS[engine]}`)
            await api.setup.install({ engine })
          } else if (act === 'update' && engine) {
            // update reuses setup:install: the installers fetch the latest
            // release and are idempotent per tag
            claimSlot('install-engine', engine, `Update ${ENGINE_LABELS[engine]}`)
            await api.setup.install({ engine })
          } else if (act === 'start' && engine) {
            claimSlot('start-engine', engine, `Start ${ENGINE_LABELS[engine]}`)
            await api.setup.start({ engine })
          } else if (act === 'stop' && engine) {
            const stopped = await api.setup.stop({ engine })
            deps.toast(stopped ? `${ENGINE_LABELS[engine]} stopped` : `${ENGINE_LABELS[engine]} was not started by purr`)
            await refreshManagerData()
          } else if (act === 'remove-engine' && engine) {
            const removed = await api.setup.remove({ engine })
            deps.toast(removed ? `${ENGINE_LABELS[engine]} removed` : `${ENGINE_LABELS[engine]} was not installed by purr`, removed ? '✓' : '!')
            await refreshManagerData()
          } else if (act === 'start-model' && modelId && engine) {
            claimSlot('start-engine', engine, `Start ${modelId}`)
            await api.setup.start({ engine, modelId })
          } else if (act === 'download-model' && modelId) {
            claimSlot('download-model', engine, `Download ${modelId}`)
            await api.setup.download({ modelId })
          } else if (act === 'delete-model' && modelId) {
            const removed = await api.setup.remove({ modelId })
            deps.toast(removed ? 'Model deleted' : 'The model was not found in the models folder', removed ? '✓' : '!')
            await refreshManagerData()
          }
        } catch (e) {
          deps.toast(e instanceof Error ? e.message : 'The action failed', '!')
          claims.length = 0
        }
      })()
    })
  }

  function renderCustomArea(): void {
    const area = $('#setupCustomArea', bodyEl)
    if (!area) return
    area.innerHTML = `
      <div class="set-row">
        <!-- row 34 (B): the custom download kind dropdown (src/renderer/src/dropdown.ts),
             mounted below, keeping the id #setupCustomKind -->
        <span id="setupCustomKindSlot"></span>
        <input class="set-input" id="setupCustomTag" placeholder="Ollama tag (e.g. qwen3:4b)" aria-label="Ollama tag" autocomplete="off" style="${customKind === 'ollama' ? '' : 'display:none;'}">
        <input class="set-input" id="setupCustomRepo" placeholder="HF repo (owner/name)" aria-label="Hugging Face repository" autocomplete="off" style="${customKind === 'hf' ? '' : 'display:none;'}">
        <input class="set-input" id="setupCustomFile" placeholder="HF file (e.g. models/m.gguf)" aria-label="Hugging Face file" autocomplete="off" style="${customKind === 'hf' ? '' : 'display:none;'}">
        <button class="act" id="setupCustomGo" style="flex:none;">Download</button>
      </div>
      <div style="font-size:10.5px;color:var(--text-3);margin-top:4px;">A Hugging Face GGUF lands in the models folder and can be started with llama.cpp.</div>`
    const kindSlot = $('#setupCustomKindSlot', area)
    const kindDD = createDropdown({
      id: 'setupCustomKind',
      ariaLabel: 'Custom download kind',
      options: [{ value: 'ollama', label: 'Ollama tag' }, { value: 'hf', label: 'Hugging Face file' }],
      value: customKind,
    })
    kindSlot?.replaceWith(kindDD)
    const kindSel = $('#setupCustomKind', area) as DropdownRoot
    const tagIn = $('#setupCustomTag', area) as HTMLInputElement
    const repoIn = $('#setupCustomRepo', area) as HTMLInputElement
    const fileIn = $('#setupCustomFile', area) as HTMLInputElement
    tagIn.value = customTag
    repoIn.value = customRepo
    fileIn.value = customFile
    const syncVisibility = (): void => {
      tagIn.style.display = customKind === 'ollama' ? '' : 'none'
      repoIn.style.display = customKind === 'hf' ? '' : 'none'
      fileIn.style.display = customKind === 'hf' ? '' : 'none'
    }
    kindSel.addEventListener('change', () => {
      customKind = kindSel.value === 'hf' ? 'hf' : 'ollama'
      syncVisibility()
    })
    tagIn.addEventListener('input', () => { customTag = tagIn.value })
    repoIn.addEventListener('input', () => { customRepo = repoIn.value })
    fileIn.addEventListener('input', () => { customFile = fileIn.value })
    $('#setupCustomGo', area).addEventListener('click', () => {
      void (async () => {
        if (customKind === 'ollama') {
          const tag = customTag.trim()
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(tag)) {
            deps.toast('Enter a valid Ollama tag (e.g. qwen3:4b)', '!')
            return
          }
          claimSlot('download-model', 'ollama', `Download ${tag}`)
          await api.setup.download({ custom: { kind: 'ollama', tag } })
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
          claimSlot('download-model', 'llamacpp', `Download ${file}`)
          // the sha256 of a custom file comes from the tree API in main (§0.7)
          await api.setup.download({ custom: { kind: 'hf', repo, file, sha256: '' } })
        }
      })().catch((e) => {
        deps.toast(e instanceof Error ? e.message : 'The download failed', '!')
        claims.length = 0
      })
    })
  }

  function renderSettingsArea(): void {
    const area = $('#setupSettingsArea', bodyEl)
    if (!area) return
    const s = deps.getSettings()
    area.innerHTML = `
      <div id="setupModelsDirBox">${modelsDirRowHtml()}</div>
      <div class="set-row">
        <input type="checkbox" id="setupKeepRunning" aria-label="Keep engines running after purr quits" ${s.keepEnginesRunning ? 'checked' : ''}>
        <span style="font-size:11.5px;color:var(--text-2);">Keep engines running after purr quits</span>
      </div>
      ${s.hasHfToken === true && !hfReplacing ? `
      <div class="ep-row">
        <span class="ep-name">Hugging Face token</span>
        <span data-role="hf-token-state" style="font-size:11.5px;color:var(--text-2);flex:1;">Token set</span>
        <button class="act" data-role="hf-token-replace" style="padding:2px 8px;font-size:10.5px;">Replace</button>
        <button class="act" data-role="hf-token-remove" style="padding:2px 8px;font-size:10.5px;">Remove</button>
      </div>` : `
      <div class="set-row">
        <input class="set-input" id="setupHfToken" type="password" placeholder="${s.hasHfToken === true ? 'New Hugging Face token' : 'Hugging Face token (optional, for gated models)'}" aria-label="Hugging Face token" autocomplete="off" value="">
        <button class="act" id="setupHfTokenSave" style="flex:none;">Save</button>${hfReplacing ? `
        <button class="act" data-role="hf-token-cancel" style="flex:none;">Cancel</button>` : ''}
      </div>`}`
    wireModelsDirRow($('#setupModelsDirBox', area))
    $('#setupKeepRunning', area).addEventListener('change', (ev) => {
      const checked = (ev.target as HTMLInputElement).checked
      void persist({ keepEnginesRunning: checked }).then((ok) => {
        if (ok) deps.toast(checked ? 'Engines will keep running after purr quits' : 'Engines will stop when purr quits')
      })
    })
    // row 59 part 1: the token travels once, write-only (main merges it);
    // an empty field saves nothing, Remove sends clearHfToken
    area.querySelector('#setupHfTokenSave')?.addEventListener('click', () => {
      const input = $('#setupHfToken', area) as HTMLInputElement
      const token = input.value.trim()
      input.value = ''
      if (!token) {
        deps.toast('Enter a Hugging Face token first', '!')
        return
      }
      void persist({ hfToken: token }).then((ok) => {
        if (ok) {
          hfReplacing = false
          deps.toast('Hugging Face token saved')
          renderSettingsArea()
        }
      })
    })
    area.querySelector('[data-role="hf-token-replace"]')?.addEventListener('click', () => {
      hfReplacing = true
      renderSettingsArea()
      ;(area.querySelector('#setupHfToken') as HTMLInputElement | null)?.focus()
    })
    area.querySelector('[data-role="hf-token-cancel"]')?.addEventListener('click', () => {
      hfReplacing = false
      renderSettingsArea()
    })
    area.querySelector('[data-role="hf-token-remove"]')?.addEventListener('click', () => {
      void persist({ clearHfToken: true }).then((ok) => {
        if (ok) {
          hfReplacing = false
          deps.toast('Hugging Face token removed')
          renderSettingsArea()
        }
      })
    })
  }

  /* ---------- public surface ---------- */

  function maybeOpenFirstRunWizard(providerOnline: boolean): void {
    if (providerOnline) return
    const s = deps.getSettings()
    if (s.setupDismissed) return
    setOpen('wizard')
  }

  function openWizard(): void {
    // row 49 part 1: the picker's 'Set up a local model' - the same modal the
    // first-run decision opens, without the dismissed check
    setOpen('wizard')
  }

  function openManager(): void {
    // the settings popover closes when the modal takes over (z-index 50 over
    // the pop's 30); settingsView keeps owning the pop's own toggle
    const pop = $('#settingsPop')
    pop.classList.remove('open')
    $('#btnSettings').setAttribute('aria-expanded', 'false')
    setOpen('manager')
  }

  // Escape closes the modal, like the other overlays
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && isOpen()) setOpen(null)
  })

  // #settingsPop's "Engines & models" button opens the manager (§7)
  $('#btnSetupManager').addEventListener('click', () => openManager())

  api.setup.onProgress(onProgress)

  return {
    maybeOpenFirstRunWizard,
    openWizard,
    openManager,
    close: () => setOpen(null),
    isOpen,
  }
}