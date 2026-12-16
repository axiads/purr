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
  EngineId, EngineStatus, LocalModelInfo, OptimizeEngineEntry, OptimizeFinding, OptimizeReport, Recommendation, SetupProbeResult, SetupProgress, TooLargeOption, EngineTuningPreview, SpeedEstimate,
} from '../../shared/contracts/types'
import type { Settings } from '../../shared/settings'
import { formatSpeedLine, measuredSpeedLine, speedSourceTip } from '../../shared/speedText'
import { engineRowButtons, isExternalEngine, isHfRepoId, EXTERNAL_TITLE } from '../../shared/engineRow'
import { createDropdown, type DropdownRoot } from './dropdown'
import { providerLogo } from './providerLogos'
import { ENGINE_LABELS, buildWizardPlan, modelActions, type PlanStep } from './setupPlan'
import { applyProgress, newStepState, readyModelName, stepDisplay, type StepState } from './setupProgress'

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

export interface SetupViewDeps {
  toast(msg: string, icon?: string): void
  getSettings(): Settings
  onSettingsChanged(s: Settings): void
  /**
   * README item (d): after a start task reaches done, main runs the existing
   * provider probe and selects the new endpoint + model; resolves with what
   * was selected (for the wizard's Ready step) or null on failure.
   */
  onEngineStarted(engine: EngineId): Promise<{ label: string; model: string | null; online?: boolean } | null>
  /** "I already have a server" opens the endpoints settings popover */
  openEndpointSettings(): void
  /** row 71 part 2: 'Use a cloud API' opens the Connections add wizard */
  openCloudApi(): void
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
  /** row 69: the step's progress state (setupProgress.ts, pure) */
  st: StepState
  logs: string[]
  el: HTMLElement
  dotEl: HTMLElement
  badgeEl: HTMLElement
  statsEl: HTMLElement
  barEl: HTMLElement
  codeEl: HTMLElement
  /** row 69 (part 5): the stall notice and its Retry / Cancel / Show log */
  noticeEl: HTMLElement
  detailsEl: HTMLDetailsElement
  /** re-runs the step (the wizard's plan step or the manager action) */
  rerun: (() => void) | null
  cancelBtn: HTMLButtonElement | null
}

/** A claim on an incoming taskId: the row is created before the invoke
    resolves, so the first progress event for the new task claims the slot. */
interface Claim {
  kind: SetupProgress['kind']
  engine: EngineId | null
  label: string
  claimed: boolean
  rerun: (() => void) | null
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
  /** row 71 part 2: the 'Too large' entries of the Other options list */
  let tooLarge: TooLargeOption[] = []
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
  /** row 69: the vLLM model field (kept across re-renders) */
  let vllmModel = ''
  /* row 76: the optimize report behind the 'Optimize' panels; the open panel
     is the engine (or external server) id whose panel is expanded */
  let optimize: OptimizeReport | null = null
  let optimizeOpen: string | null = null
  /** row 59 part 1: the stored Hugging Face token is being replaced (the
      input shows instead of 'Token set'); the token itself never reaches
      the renderer, only hasHfToken */
  let hfReplacing = false
  /** row 70 (partea 2): tuning-ul de lansare - preview-ul (linia simpla +
      panoul Advanced) pentru recomandarea selectionata (wizard) si pentru
      randul de model extins (manager); overrides-urile sunt tinute de main
      per engine + model (<enginesDir>/tuning.json) */
  let tuningPreview: EngineTuningPreview | null = null
  let tuningAdvancedOpen = false
  let tuningExpanded: { engine: EngineId; modelId: string } | null = null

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

  /* ---------- step 1: Your machine (row 71 part 2 redesign) ---------- */

  /** The engine logo of row 56 part 9 at a fixed pixel size; Strata picks its
      dark/light variant from the theme inside providerLogo. */
  function logoSvg(engine: EngineId, px: number): string {
    const logo = providerLogo(engine)
    if (!logo) return ''
    return logo.replace(/^<svg /, `<svg width="${px}" height="${px}" `)
  }

  /** Card VRAM / RAM in the owner's wording ('24 GB', '64 GB'): the nominal
      size of the card, rounded to the whole GB. */
  function cardGb(mib: number): string {
    return `${Math.max(1, Math.round(mib / 1024))} GB`
  }

  /**
   * Row 71 part 2: the hardware summary card, the owner's one-liner
   * ('NVIDIA RTX 3090 - 24 GB VRAM - 64 GB RAM') plus a small detail line.
   */
  function hardwareSummaryHtml(hw: SetupProbeResult['hardware']): string {
    const vramGpus = hw.gpus.filter((g) => g.vramMiB > 0)
    const gpuPart = vramGpus.length
      ? vramGpus.map((g) => `${g.name} - ${cardGb(g.vramMiB)} VRAM`).join(', ')
      : hw.unifiedMiB
        ? 'Apple Silicon'
        : 'No GPU detected'
    const ramPart = hw.unifiedMiB ? `${cardGb(hw.unifiedMiB)} unified` : `${cardGb(hw.totalRamMiB)} RAM`
    const headline = vramGpus.length || hw.unifiedMiB ? `${gpuPart} - ${ramPart}` : `${ramPart} - no GPU`
    const details = `${hw.platform} · ${hw.arch}${hw.glibc ? ` · glibc ${hw.glibc}` : ''} · ${hw.cpuModel} · ${hw.cpuCores} cores · ${fmtBytes(hw.freeDiskMiB * 1024 * 1024)} free`
    return `<div class="summary-box" id="setupHwSummary">
      <div style="font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(headline)}">${esc(headline)}</div>
      <div class="mono" style="font-size:10.5px;color:var(--text-3);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(details)}">${esc(details)}</div>
    </div>`
  }

  /**
   * Row 71 part 2: the memory a model needs, in the budget's own wording.
   * No speed class is shown: neither the Strata nor the Basalt documentation
   * carries a documented tok/s figure for a local install (the Strata README
   * figures are the owner's AI server, not consumer cards), and the row asks
   * for a class 'only when backed by a documented figure'.
   */
  function needsText(r: Recommendation): string {
    const mib = r.fit === 'gpu' ? r.model.minVramMiB : r.model.minRamMiB
    const what = r.fit === 'gpu' ? 'VRAM' : r.fit === 'unified' ? 'unified memory' : 'RAM'
    // a Strata pack on a card also needs its documented system RAM (the
    // experts the card does not hold; recommend.ts fits() checks it too)
    const ram = r.fit === 'gpu' && r.engine === 'strata' && r.model.minRamMiB > 0 ? ` and ${cardGb(r.model.minRamMiB)} RAM` : ''
    return `needs ${cardGb(mib)} ${what}${ram}`
  }

  /**
   * Row 73 item 3: the 'about X-Y tok/s on your GPU' line, shown only when
   * the sourced table (src/shared/benchmarks.json) has a basis for this
   * machine, engine and model; nothing is rendered when there is none. The
   * info tip (title) names the source, says measured or estimate, and
   * explains tok/s in one plain line for beginners ('about N words per
   * second').
   *
   * After the start, the Ready view puts the speed row 70's warm-up measured
   * next to this estimate (measuredSpeedLine, 'Measured on your PC: N
   * tok/s').
   */
  function speedLineHtml(speed: SpeedEstimate | undefined, fit: Recommendation['fit'], role: string): string {
    if (!speed) return ''
    const where = fit === 'gpu' ? 'on your GPU' : 'on this machine'
    const tip = esc(`${speedSourceTip(speed)} tok/s means tokens per second; a token is about three quarters of a word. Your speed can differ with the context length and the rest of the machine.`)
    return `<div data-role="${role}" style="font-size:11px;color:var(--text-2);margin-top:4px;" title="${tip}">${esc(formatSpeedLine(speed, where))} <span style="cursor:help;">&#9432;</span></div>`
  }

  function recommendedCardHtml(r: Recommendation, active: boolean): string {
    return `<div class="summary-box" data-rec="0" role="button" tabindex="0" aria-pressed="${active}" style="cursor:pointer;${active ? 'border-color:var(--accent);' : ''}">
      <div style="display:flex;align-items:center;gap:10px;">
        <span style="width:32px;height:32px;flex:none;display:inline-flex;align-items:center;justify-content:center;" data-role="rec-logo">${logoSvg(r.engine, 30)}</span>
        <div style="flex:1;min-width:0;">
          <div style="display:flex;align-items:center;gap:8px;">
            <b style="font-size:13px;" data-role="rec-engine">${esc(ENGINE_LABELS[r.engine])}</b>
            <span class="m-badge">Recommended</span>
          </div>
          <div style="font-size:12px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" data-role="rec-model" title="${esc(r.model.label)}">${esc(r.model.label)}</div>
        </div>
      </div>
      <div class="mono" style="font-size:10.5px;color:var(--text-3);margin-top:6px;" data-role="rec-meta">download ${fmtBytes(r.model.sizeBytes)} · ${needsText(r)}</div>
      <div style="font-size:11px;color:var(--text-2);margin-top:4px;" data-role="rec-why">${esc(r.why ?? r.reason)}</div>
      ${speedLineHtml(r.speed, r.fit, 'rec-speed')}
    </div>`
  }

  function otherOptionRowHtml(r: Recommendation, i: number, active: boolean): string {
    const fitBadge = r.fit === 'gpu' ? 'Fits your GPU' : r.fit === 'unified' ? 'Fits your memory' : 'Fits'
    return `<div class="ep-row" data-rec="${i}" role="button" tabindex="0" aria-pressed="${active}" style="cursor:pointer;${active ? 'background:var(--surface-2);' : ''}" title="${esc(r.reason)}">
      <span class="ep-dot${active ? ' on' : ''}"></span>
      <span class="ep-name"><b>${esc(ENGINE_LABELS[r.engine])}</b> · ${esc(r.model.label)}</span>
      <span class="m-badge">${fitBadge}</span>
      <span class="mono" style="font-size:10.5px;color:var(--text-3);">${fmtBytes(r.model.sizeBytes)}</span>
    </div>
    <div style="font-size:10.5px;color:var(--text-3);margin:0 0 4px 14px;">${esc(r.why ?? r.reason)}</div>
    ${speedLineHtml(r.speed, r.fit, 'opt-speed')}`
  }

  /** Row 71 part 2: a 'Too large' entry: disabled (no role, no click) with
      the reason next to the badge and under the row. */
  function tooLargeRowHtml(t: TooLargeOption): string {
    return `<div class="ep-row" data-toolarge="${esc(t.engine)}" aria-disabled="true" style="opacity:.55;" title="${esc(t.reason)}">
      <span class="ep-dot"></span>
      <span class="ep-name"><b>${esc(ENGINE_LABELS[t.engine])}</b> · ${esc(t.model.label)}</span>
      <span class="m-badge">Too large</span>
      <span class="mono" style="font-size:10.5px;color:var(--text-3);">${fmtBytes(t.model.sizeBytes)}</span>
    </div>
    <div style="font-size:10.5px;color:var(--text-3);margin:0 0 4px 14px;">${esc(t.reason)}</div>`
  }

  function renderStep1(): void {
    step = 1
    selectedInfo = null
    titleEl.textContent = 'Get started'
    bodyEl.innerHTML = '<div class="summary-box"><span style="font-size:12px;color:var(--text-2);">Checking this machine…</span></div>'
    footEl.innerHTML = ''
    void (async () => {
      try {
        const [probeResult, recResult, modelList, tooLargeList] = await Promise.all([
          api.setup.probe(), api.setup.recommend(), api.setup.models(), api.setup.tooLarge(),
        ])
        if (mode !== 'wizard' || step !== 1) return
        probe = probeResult
        recs = recResult
        tooLarge = tooLargeList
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
    // row 71 part 2: the big 'Recommended for your PC' card is recs[0]; the
    // other fitting recommendations, the 'Too large' entries and the two
    // escapes (an existing server, a cloud API) form the compact list below.
    const top = recs[0] ?? null
    const otherRows = recs.slice(1).map((r, i) => otherOptionRowHtml(r, i + 1, selectedRec === r)).join('')
    const tooLargeRows = tooLarge.map((t) => tooLargeRowHtml(t)).join('')
    const escapes = `
      <div class="ep-row" id="setupHaveServer" role="button" tabindex="0" style="cursor:pointer;">
        <span class="ep-dot"></span>
        <span class="ep-name">I already have a server</span>
        <span class="m-badge">connect</span>
      </div>
      <div class="ep-row" id="setupUseCloudApi" role="button" tabindex="0" style="cursor:pointer;">
        <span class="ep-dot"></span>
        <span class="ep-name">Use a cloud API</span>
        <span class="m-badge">add connection</span>
      </div>`
    bodyEl.innerHTML = `
      ${hardwareSummaryHtml(probe.hardware)}
      <div class="pop-lab" style="margin-top:10px;"><span>recommended for your PC</span></div>
      ${top
        ? recommendedCardHtml(top, selectedRec === top)
        : '<div class="summary-box"><span style="font-size:12px;color:var(--text-2);">No recommendation fits this machine; use the manager to install an engine yourself.</span></div>'}
      <div class="pop-lab" style="margin-top:10px;"><span>other options</span></div>
      <div id="setupOtherOptions">${otherRows}${tooLargeRows}${escapes}</div>
      <div id="setupTuningBlock"></div>`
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
    const have = $('#setupHaveServer', bodyEl)
    const openHaveServer = (ev: Event): void => {
      // §7: opens the endpoints settings; the wizard closes without marking
      // setupDismissed (only Skip does that). stopPropagation: the click would
      // otherwise reach settingsView's outside-click listener and close the
      // popover this handler just opened.
      ev.stopPropagation()
      deps.openEndpointSettings()
      setOpen(null)
    }
    have.addEventListener('click', openHaveServer)
    have.addEventListener('keydown', (ev: Event) => {
      const key = (ev as KeyboardEvent).key
      if (key === 'Enter' || key === ' ') { ev.preventDefault(); openHaveServer(ev) }
    })
    const cloud = $('#setupUseCloudApi', bodyEl)
    const openCloud = (ev: Event): void => {
      ev.stopPropagation()
      deps.openCloudApi()
      setOpen(null)
    }
    cloud.addEventListener('click', openCloud)
    cloud.addEventListener('keydown', (ev: Event) => {
      const key = (ev as KeyboardEvent).key
      if (key === 'Enter' || key === ' ') { ev.preventDefault(); openCloud(ev) }
    })
    // row 70: linia cu setarile alese pentru recomandarea selectionata
    void loadWizardTuning()
  }

  /* ---------- row 70 (partea 2): tuning preview + Advanced panel ---------- */

  /** Preview-ul pentru recomandarea selectionata; se re-incarca la selectionare. */
  async function loadWizardTuning(): Promise<void> {
    const rec = selectedRec
    if (!rec) {
      tuningPreview = null
      renderWizardTuningBlock()
      return
    }
    try {
      const p = await api.setup.tuning({ engine: rec.engine, modelId: rec.model.id })
      if (mode !== 'wizard' || step !== 1 || selectedRec !== rec) return
      tuningPreview = p
    } catch {
      if (mode !== 'wizard' || step !== 1 || selectedRec !== rec) return
      tuningPreview = null
    }
    renderWizardTuningBlock()
  }

  function renderWizardTuningBlock(): void {
    const block = $('#setupTuningBlock', bodyEl)
    if (!block) return
    const rec = selectedRec
    if (!rec) {
      block.innerHTML = ''
      return
    }
    block.innerHTML = tuningBlockHtml(tuningPreview)
    wireTuningBlock(block, rec.engine, rec.model.id, () => { void loadWizardTuning() })
  }

  /**
   * Row 70: blocul de tuning (o linie simpla + panoul 'Advanced'), doar cu
   * clase existente (.summary-box/.act/.set-row/.set-input/.set-select/
   * .m-badge). Campurile vin de la main (tuningPreviewFor); valorile se
   * trimit ca string, mainul le normalizeaza (normalizeTuningOverrides).
   */
  function tuningBlockHtml(preview: EngineTuningPreview | null): string {
    if (!preview) {
      return '<div class="summary-box" style="margin-top:8px;"><span style="font-size:11.5px;color:var(--text-2);">Tuning…</span></div>'
    }
    const fields = preview.fields
      .map((f) => {
        const control = f.options
          ? `<select class="set-select" data-tuning-key="${esc(f.key)}" aria-label="${esc(f.label)}">${f.options
            .map((o) => `<option value="${esc(o)}"${o === f.value ? ' selected' : ''}>${esc(o)}</option>`)
            .join('')}</select>`
          : `<input class="set-input" type="text" data-tuning-key="${esc(f.key)}" value="${esc(f.value)}" aria-label="${esc(f.label)}" autocomplete="off">`
        return `<div class="set-row"><span style="font-size:11px;color:var(--text-2);">${esc(f.label)}</span>${control}</div>`
      })
      .join('')
    return `<div class="summary-box" style="margin-top:8px;">
      <div style="display:flex;align-items:center;gap:8px;">
        <span style="font-size:12px;color:var(--text);flex:1;">${esc(preview.line)}</span>
        <button class="act" data-tuning-toggle style="padding:2px 8px;font-size:10.5px;" aria-expanded="${tuningAdvancedOpen}">Advanced</button>
      </div>
      ${tuningAdvancedOpen ? `<div style="margin-top:8px;">${fields}
        <div class="set-row" style="margin-top:6px;">
          <button class="act primary" data-tuning-save style="padding:2px 8px;font-size:10.5px;">Save</button>
          <button class="act" data-tuning-reset style="padding:2px 8px;font-size:10.5px;">Reset to auto</button>
          ${preview.overridden ? '<span class="m-badge">custom</span>' : ''}
        </div></div>` : ''}
    </div>`
  }

  function wireTuningBlock(container: HTMLElement, engine: EngineId, modelId: string, refresh: () => void): void {
    container.querySelector('[data-tuning-toggle]')?.addEventListener('click', () => {
      tuningAdvancedOpen = !tuningAdvancedOpen
      refresh()
    })
    container.querySelector('[data-tuning-save]')?.addEventListener('click', () => {
      void (async () => {
        const overrides: Record<string, string> = {}
        for (const input of $$('[data-tuning-key]', container)) {
          const key = input.getAttribute('data-tuning-key')
          const value = (input as HTMLInputElement).value.trim()
          if (key && value) overrides[key] = value
        }
        try {
          await api.setup.tuningSet({ engine, modelId, overrides })
          deps.toast('Tuning saved')
          refresh()
        } catch (e) {
          deps.toast(e instanceof Error ? e.message : 'Could not save the tuning', '!')
        }
      })()
    })
    container.querySelector('[data-tuning-reset]')?.addEventListener('click', () => {
      void (async () => {
        try {
          await api.setup.tuningSet({ engine, modelId, overrides: null })
          deps.toast('Tuning reset to auto')
          refresh()
        } catch (e) {
          deps.toast(e instanceof Error ? e.message : 'Could not reset the tuning', '!')
        }
      })()
    })
  }


  function renderStep1Foot(): void {
    footEl.innerHTML = ''
    // row 71 part 2: 'I already have a server' moved into the Other options
    // list; the foot keeps the primary Install and the Skip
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
    footEl.append(skip, install)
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
    const tv = addTaskRow(s.kind, s.engine, s.label, () => { void runStep(s) })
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
    const s = plan[plan.length - 1]
    // re-probe at the end of the plan: an Ollama plan pulls its model after
    // the start step, so the model list is only complete now
    const engineId = plan.find((p) => p.kind === 'start-engine')?.engine ?? s?.engine
    const info = (engineId ? await deps.onEngineStarted(engineId) : null) ?? null
    const engineName = engineId ? ENGINE_LABELS[engineId] : 'the local engine'
    // row 69 (part 6): Ready only when the probe saw the started server and a
    // model is selected; otherwise a plain reason and the next actions
    if (!info || info.online === false || !info.model) {
      showNotReady(engineName, info)
      return
    }
    selectedInfo = info
    // row 69 (relaunch): a finished setup is remembered (main already saved
    // the connection, the model and the managed engine); the wizard never
    // opens by itself again
    void persist({ setupCompleted: true })
    step = 3
    titleEl.textContent = 'Ready'
    const modelName = readyModelName(selectedRec?.model.label ?? info.model)
    // row 70 (partea 3): viteza masurata de warm-up si notea de reincercare,
    // citite din mesajul de done al task-ului de start (starea de succes)
    // (a Strata plan starts the server in its download step, row 69)
    const startTv = [...tasks.values()].find(
      (tv) => (tv.kind === 'start-engine' || tv.kind === 'download-model') && tv.phase === 'done' && /warm-up|retried once/.test(tv.message),
    )
    const speed = startTv ? (/warm-up ([\d.]+) tok\/s/.exec(startTv.message)?.[1] ?? null) : null
    // row 73 item 4: the measured warm-up speed next to the table's estimate
    // for the card the user installed (same engine), when there is one
    const estimate = selectedRec && selectedRec.engine === engineId ? selectedRec.speed : undefined
    const speedText = speed !== null && Number.isFinite(Number(speed)) ? measuredSpeedLine(Number(speed), estimate) : null
    const retried = startTv !== undefined && startTv.message.includes('retried once with safe defaults')
    bodyEl.innerHTML = `
      <div id="setupReadyLine" style="font-size:13px;color:var(--text);margin-bottom:8px;"><b>Ready: ${esc(modelName)} on ${esc(engineName)}</b></div>
      <div class="summary-box">
        <ul>
          <li><b>Engine</b> ${esc(engineName)}${info.label ? ` · ${esc(info.label)}` : ''} · running</li>
          <li><b>Model</b> <span class="mono">${esc(info.model)}</span> · selected</li>
          ${speedText ? `<li data-role="ready-speed"><b>Speed</b> ${esc(speedText)}</li>` : ''}
          ${retried ? '<li><b>Note</b> the tuned launch failed; purr retried once with safe defaults</li>' : ''}
        </ul>
      </div>
      <div style="font-size:12px;color:var(--text-2);">purr is connected. Send a message any time.</div>`
    footEl.innerHTML = ''
    const start = document.createElement('button')
    start.className = 'act primary'
    start.id = 'setupStartChatting'
    start.textContent = 'Start chatting'
    start.addEventListener('click', () => setOpen(null))
    footEl.append(start)
  }

  /** Row 69 (part 6): the server started but purr could not reach it or
      found no model on it. The task rows (and their logs) stay visible. */
  function showNotReady(engineName: string, info: { label: string; model: string | null; online?: boolean } | null): void {
    titleEl.textContent = 'Not ready'
    const reason = !info || info.online === false
      ? `${engineName} started, but purr could not reach it to connect. It may still be loading the model or it stopped.`
      : `${engineName} answers, but it lists no model purr can select.`
    const area = $('#setupTaskArea', bodyEl)
    const box = document.createElement('div')
    box.id = 'setupNotReady'
    box.className = 'summary-box'
    box.style.marginTop = '8px'
    box.textContent = `${reason} Retry the start, choose a smaller model, or open the log below.`
    bodyEl.querySelector('#setupNotReady')?.remove()
    if (area) area.after(box)
    else bodyEl.append(box)
    footEl.innerHTML = ''
    const mk = (id: string, label: string, fn: () => void, primary = false): void => {
      const b = document.createElement('button')
      b.className = primary ? 'act primary' : 'act'
      b.id = id
      b.textContent = label
      b.addEventListener('click', fn)
      footEl.append(b)
    }
    mk('setupNotReadyLog', 'Show log', () => {
      for (const d of $$<HTMLDetailsElement>('#setupTaskArea details', bodyEl)) d.open = true
    })
    mk('setupNotReadyOther', 'Choose another model', () => renderStep1())
    mk('setupNotReadyRetry', 'Retry', () => {
      box.remove()
      titleEl.textContent = 'Installing'
      const startIdx = plan.findIndex((p) => p.kind === 'start-engine')
      planIndex = (startIdx >= 0 ? startIdx : plan.length - 1) - 1
      footEl.innerHTML = ''
      advancePlan()
    }, true)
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

  function addTaskRow(kind: SetupProgress['kind'], engine: EngineId | null, label: string, rerun: (() => void) | null = null): TaskView {
    const el = document.createElement('div')
    el.style.marginBottom = '12px'
    el.innerHTML = `
      <div class="ep-row">
        <span class="ep-dot"></span>
        <span class="ep-name">${esc(label)}</span>
        <span class="m-badge">queued</span>
      </div>
      <div class="track"><div class="indet" style="width:0%;"></div></div>
      <div class="mono" style="font-size:10.5px;color:var(--text-3);margin-top:4px;"></div>
      <div data-stall style="display:none;font-size:11px;color:var(--text-2);margin-top:4px;"><span data-stall-text></span></div>
      <details style="margin-top:4px;"><summary style="cursor:pointer;font-size:11px;color:var(--text-3);">Log</summary><div class="codebox" style="margin:6px 0 0;"></div></details>`
    const dotEl = el.querySelector('.ep-dot') as HTMLElement
    const badgeEl = el.querySelector('.m-badge') as HTMLElement
    const statsEl = el.querySelector('.mono') as HTMLElement
    const barEl = el.querySelector('.track>div') as HTMLElement
    const codeEl = el.querySelector('.codebox') as HTMLElement
    const noticeEl = el.querySelector('[data-stall]') as HTMLElement
    const detailsEl = el.querySelector('details') as HTMLDetailsElement
    const tv: TaskView = {
      taskId: '', kind, engine, label, phase: 'queued', message: '', st: newStepState(Date.now()), logs: [],
      el, dotEl, badgeEl, statsEl, barEl, codeEl, noticeEl, detailsEl, rerun, cancelBtn: null,
    }
    dotEl.style.background = 'var(--text-3)'
    const area = taskArea()
    if (area) area.appendChild(el)
    ensureTicker()
    return tv
  }

  /* row 69 (parts 4/5): elapsed time, speed and the stall notice move even
     when no event arrives, so a running step never looks frozen */
  let ticker: number | null = null
  function ensureTicker(): void {
    if (ticker !== null) return
    ticker = window.setInterval(() => {
      let running = 0
      for (const tv of tasks.values()) {
        if (isTerminal(tv.phase)) continue
        running++
        renderProgress(tv)
      }
      if (running === 0 && ticker !== null) {
        window.clearInterval(ticker)
        ticker = null
      }
    }, 1000)
  }

  /** The bar, the stats line and the stall notice from the step's state. */
  function renderProgress(tv: TaskView): void {
    const d = stepDisplay(tv.st, Date.now())
    if (d.barPct === null) {
      tv.barEl.classList.add('indet')
      tv.barEl.style.width = '100%'
      tv.barEl.classList.remove('warnfill')
    } else {
      tv.barEl.classList.remove('indet')
      tv.barEl.style.width = `${d.barPct.toFixed(1)}%`
      tv.barEl.classList.toggle('warnfill', d.warn)
    }
    tv.statsEl.textContent = d.stats
    if (d.stall === 0) {
      tv.noticeEl.style.display = 'none'
      return
    }
    tv.noticeEl.style.display = ''
    const text = tv.noticeEl.querySelector('[data-stall-text]') as HTMLElement
    text.textContent = d.stallText
    if (d.stall === 2 && !tv.noticeEl.querySelector('[data-stall-actions]')) {
      const box = document.createElement('div')
      box.setAttribute('data-stall-actions', '')
      box.style.marginTop = '4px'
      const mk = (label: string, attr: string, fn: () => void): void => {
        const b = document.createElement('button')
        b.className = 'act'
        b.setAttribute(attr, '')
        b.textContent = label
        b.style.padding = '2px 8px'
        b.style.fontSize = '10.5px'
        b.style.marginRight = '6px'
        b.addEventListener('click', fn)
        box.appendChild(b)
      }
      if (tv.rerun) {
        const rerun = tv.rerun
        mk('Retry', 'data-stall-retry', () => {
          // the stuck task is cancelled first, then the step runs again
          if (tv.taskId) void api.setup.cancel({ taskId: tv.taskId })
          tv.rerun = null
          rerun()
        })
      }
      mk('Cancel', 'data-stall-cancel', () => {
        if (tv.taskId) void api.setup.cancel({ taskId: tv.taskId })
      })
      mk('Show log', 'data-stall-log', () => {
        tv.detailsEl.open = true
      })
      tv.noticeEl.appendChild(box)
    }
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

  function updateTaskRow(tv: TaskView, p: SetupProgress): void {
    tv.phase = p.phase
    if (p.message) tv.message = p.message
    applyProgress(tv.st, p, Date.now())
    // row 69 (macOS Ollama): the step offers the page to install from and
    // goes on by itself once the install is detected
    if (p.openUrl && !isTerminal(p.phase) && !tv.el.querySelector('[data-open-url]')) {
      const url = p.openUrl
      const b = document.createElement('button')
      b.className = 'act'
      b.setAttribute('data-open-url', url)
      b.textContent = `Open ${new URL(url).hostname}`
      b.style.padding = '2px 8px'
      b.style.fontSize = '10.5px'
      b.addEventListener('click', () => { void api.win.openExternal(url) })
      tv.el.querySelector('.ep-row')?.appendChild(b)
    }
    if (isTerminal(p.phase)) tv.el.querySelector('[data-open-url]')?.remove()
    if (p.logLine) {
      // the throttler joins lines that arrived within one interval (row 69)
      tv.logs.push(...p.logLine.split('\n'))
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
    // row 69: bar (determinate, indeterminate or full when done), stats line
    // (stage, bytes, percent, speed, time left, elapsed) and the stall notice
    renderProgress(tv)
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
      if (mode === 'wizard' && step === 2 && planIndex >= 0 && tv.rerun !== null && (p.phase === 'error' || p.phase === 'cancelled')) {
        stepFailed(tv)
      }
      // README item (d): a start task that reached done -> re-probe + select
      // row 69 (part 6): a Strata download is its launch (main runs
      // `strata launch`, which leaves the server running), so it ends the
      // same way: probe, connection, model selected
      if (p.phase === 'done' && tv.engine && (tv.kind === 'start-engine' || (tv.kind === 'download-model' && tv.engine === 'strata'))) {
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
      const created = addTaskRow(p.kind, claim.engine, claim.label, claim.rerun)
      created.taskId = p.taskId
      tasks.set(p.taskId, created)
      tv = created
    }
    updateTaskRow(tv, p)
  }

  function claimSlot(kind: SetupProgress['kind'], engine: EngineId | null, label: string, rerun: (() => void) | null = null): void {
    claims.push({ kind, engine, label, claimed: false, rerun })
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
    // row 76: the optimize report arrives on its own; a failed read keeps the
    // last report (the engine rows above are already correct)
    try {
      const report = await api.setup.optimize()
      if (mode !== 'manager') return
      optimize = report
    } catch {
      /* keep the last report */
    }
    if (mode === 'manager') renderManagerDynamic()
  }

  function renderManagerDynamic(): void {
    const engineArea = $('#setupEngineArea', bodyEl)
    const modelArea = $('#setupModelArea', bodyEl)
    if (!engineArea || !modelArea || !probe) return
    engineArea.innerHTML = `
      <div class="pop-lab"><span>engines</span></div>
      ${probe.engines.map((e) => engineManagerRow(e) + optimizePanelFor(e.id) + (e.id === 'vllm' ? vllmFieldHtml(e) : '')).join('')}
      ${(optimize?.engines ?? []).filter((x) => !MANAGED_ENGINE_IDS.includes(x.id)).map(externalManagerRow).join('')}
      <div class="pop-lab" style="margin-top:10px;"><span>models</span></div>`
    for (const btn of $$('#setupEngineArea [data-act]', engineArea)) wireManagerButton(btn)
    wireVllmField(engineArea)
    const engineIds: EngineId[] = ['llamacpp', 'ollama', 'strata', 'basalt', 'vllm']
    modelArea.innerHTML = engineIds
      .map((id) => modelRowsFor(id))
      .filter((s) => s)
      .join('')
    for (const btn of $$('#setupModelArea [data-act]', modelArea)) wireManagerButton(btn)
    // row 70: panoul de tuning al randului de model extins (cate unul)
    if (tuningExpanded) {
      const slot = modelArea.querySelector<HTMLElement>('[data-tuning-slot]')
      if (slot) {
        const { engine, modelId } = tuningExpanded
        slot.innerHTML = tuningBlockHtml(null)
        void (async () => {
          try {
            const p = await api.setup.tuning({ engine, modelId })
            if (mode !== 'manager' || !tuningExpanded || tuningExpanded.engine !== engine || tuningExpanded.modelId !== modelId) return
            slot.innerHTML = tuningBlockHtml(p)
            wireTuningBlock(slot, engine, modelId, () => { renderManagerDynamic() })
          } catch (e) {
            slot.innerHTML = `<div class="summary-box"><span style="font-size:11.5px;color:var(--bad);">${esc(e instanceof Error ? e.message : 'The tuning preview failed')}</span></div>`
          }
        })()
      }
    }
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

  /** Row 69: vLLM serves the Hugging Face model the user names (no catalog
      entry); its Start lives here, next to the field, once installed. */
  function vllmFieldHtml(e: EngineStatus): string {
    if (!e.supported || e.installed === 'none' || e.running) return ''
    return `
      <div class="set-row" id="setupVllmRow" style="display:flex;gap:6px;align-items:center;margin:2px 0 6px;">
        <input class="set-input" id="setupVllmModel" placeholder="Hugging Face model for vLLM (owner/name)" aria-label="Hugging Face model for vLLM" autocomplete="off" value="${esc(vllmModel)}">
        <button class="act" id="setupVllmStart" style="flex:none;padding:2px 8px;font-size:10.5px;">Start vLLM</button>
      </div>`
  }

  function wireVllmField(area: HTMLElement): void {
    const input = area.querySelector<HTMLInputElement>('#setupVllmModel')
    const go = area.querySelector<HTMLButtonElement>('#setupVllmStart')
    if (!input || !go) return
    input.addEventListener('input', () => { vllmModel = input.value })
    go.addEventListener('click', () => {
      const repo = input.value.trim()
      if (!isHfRepoId(repo)) {
        deps.toast('Enter a Hugging Face model as owner/name (for example Qwen/Qwen3-8B)', '!')
        return
      }
      void (async () => {
        try {
          claimSlot('start-engine', 'vllm', `Start vLLM ${repo}`, () => go.click())
          await api.setup.start({ engine: 'vllm', modelId: repo })
        } catch (err) {
          deps.toast(err instanceof Error ? err.message : 'The action failed', '!')
          claims.length = 0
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
    // row 76: the 'Optimize' button appears once the report has an entry for
    // this engine (the report reads its settings from the engine's own docs)
    const hasOptimize = (optimize?.engines ?? []).some((x) => x.id === e.id)
    const optBtn = hasOptimize ? `<button class="act" data-act="optimize" data-engine="${e.id}" style="padding:2px 8px;font-size:10.5px;">Optimize</button>` : ''
    return `<div class="ep-row"><span class="ep-dot${e.running ? ' on' : ''}"></span><span class="ep-name" title="${esc(e.unsupportedReason ?? e.binary ?? '')}">${esc(label)}</span>${badges}${engineRowButtonsHtml(e)}${optBtn}</div>`
  }

  /* row 76: the ids of the engines purr manages; an optimize entry with any
     other id is an external local server (LM Studio and friends) and gets
     its own row, never an engine row */
  const MANAGED_ENGINE_IDS: string[] = ['ollama', 'llamacpp', 'strata', 'basalt', 'vllm']

  function optimizePanelFor(id: string): string {
    if (optimizeOpen !== id) return ''
    const entry = optimize?.engines.find((x) => x.id === id)
    return entry ? optimizePanelHtml(entry) : ''
  }

  /** row 76: an external local server purr identified on a documented port;
      its own row, and purr never edits its config (the step + copy button
      inside the panel is what it offers instead of Apply). */
  function externalManagerRow(x: OptimizeEngineEntry): string {
    return `<div class="ep-row"><span class="ep-dot on"></span><span class="ep-name" title="${esc(x.baseUrl ?? '')}">${esc(x.label)}</span><span class="m-badge">running</span><span class="m-badge" title="A local server purr does not manage; purr never edits its config">external</span><button class="act" data-act="optimize" data-engine="${esc(x.id)}" style="padding:2px 8px;font-size:10.5px;">Optimize</button></div>${optimizePanelFor(x.id)}`
  }

  /** row 76: the panel under an engine row: the findings in plain words, the
      exact step with a copy button for an engine purr does not manage,
      'Apply' for one it manages, and the 'Switch model' offer (the row 71
      recommendation, installed through the normal setup flow). */
  function optimizePanelHtml(x: OptimizeEngineEntry): string {
    const rows: string[] = []
    if (x.note) rows.push(`<div class="set-row" style="font-size:10.5px;color:var(--text-3);">${esc(x.note)}</div>`)
    if (x.findings.length === 0) {
      rows.push('<div class="set-row" style="font-size:11px;color:var(--text-2);">Nothing looks off.</div>')
    } else {
      for (const f of x.findings) rows.push(optimizeFindingHtml(f, x.managed && x.running))
    }
    if (x.managed && x.running) {
      rows.push('<div class="set-row" style="margin-top:4px;"><button class="act primary" data-act="apply-optimize" data-engine="' + esc(x.id) + '" style="padding:2px 8px;font-size:10.5px;" title="Apply the tuned launch settings and restart the engine">Apply</button></div>')
    }
    if (x.suggestion) {
      rows.push(`<div class="ep-row" style="margin-top:4px;"><span class="ep-name" style="font-size:11px;">Switch model: ${esc(x.suggestion.label)}</span><button class="act" data-act="install-suggestion" data-model="${esc(x.suggestion.modelId)}" data-sugg-engine="${esc(x.suggestion.engine)}" style="padding:2px 8px;font-size:10.5px;">Install</button></div>`)
      rows.push(`<div class="set-row" style="font-size:10.5px;color:var(--text-3);">${esc(x.suggestion.reason)}</div>`)
      // row 73: the sourced figure of the suggestion, only with a basis
      rows.push(speedLineHtml(x.suggestion.speed, x.suggestion.fit, 'opt-sugg-speed'))
    }
    const domId = `setupOptimizePanel-${x.id.replace(/[^a-zA-Z0-9]/g, '-')}`
    return `<div class="set-row" id="${domId}" style="margin:2px 0 8px;padding:6px 8px;border:1px solid var(--border-2);border-radius:8px;">${rows.join('')}</div>`
  }

  function optimizeFindingHtml(f: OptimizeFinding, managedAndRunning: boolean): string {
    // the exact step is what purr shows for an engine it does not manage;
    // for one it manages, the panel's Apply button carries the fix
    const step = f.step && !managedAndRunning
      ? `<div class="set-row" data-role="opt-step-label" style="font-size:10.5px;color:var(--text-2);margin-top:2px;">${esc(f.step.label)}</div><div class="set-row" style="display:flex;gap:6px;align-items:center;margin-top:2px;"><span class="mono" style="font-size:10.5px;color:var(--text-2);flex:1;overflow-wrap:anywhere;" title="${esc(f.step.source)}">${esc(f.step.copyText)}</span><button class="act" data-act="copy-step" data-copy="${esc(f.step.copyText)}" style="flex:none;padding:2px 8px;font-size:10.5px;">Copy</button></div>`
      : ''
    return `<div class="set-row" style="font-size:11px;margin-top:4px;">${esc(f.text)}${step}</div>`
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
        // row 70: butonul Tune + slotul panoului de tuning (cand e extins)
        const tuneActive = tuningExpanded !== null && tuningExpanded.engine === engineId && tuningExpanded.modelId === m.id
        const tuneBtn = `<button class="act" data-act="tune-model" data-engine="${engineId}" data-model="${esc(m.id)}" style="padding:2px 8px;font-size:10.5px;">${tuneActive ? 'Hide tuning' : 'Tune'}</button>`
        const slot = tuneActive ? `<div data-tuning-slot data-tuning-model="${esc(m.id)}" style="margin:4px 0 8px;"></div>` : ''
        return `<div class="ep-row"><span class="ep-name" title="${esc(m.id)}">${esc(m.label)}</span>${size}${state}${acts.join(' ')} ${tuneBtn}</div>${slot}`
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
            claimSlot('install-engine', engine, `Install ${ENGINE_LABELS[engine]}`, () => btn.click())
            await api.setup.install({ engine })
          } else if (act === 'update' && engine) {
            // update reuses setup:install: the installers fetch the latest
            // release and are idempotent per tag
            claimSlot('install-engine', engine, `Update ${ENGINE_LABELS[engine]}`, () => btn.click())
            await api.setup.install({ engine })
          } else if (act === 'start' && engine) {
            claimSlot('start-engine', engine, `Start ${ENGINE_LABELS[engine]}`, () => btn.click())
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
            claimSlot('start-engine', engine, `Start ${modelId}`, () => btn.click())
            await api.setup.start({ engine, modelId })
          } else if (act === 'download-model' && modelId) {
            claimSlot('download-model', engine, `Download ${modelId}`, () => btn.click())
            await api.setup.download({ modelId })
          } else if (act === 'delete-model' && modelId) {
            const removed = await api.setup.remove({ modelId })
            deps.toast(removed ? 'Model deleted' : 'The model was not found in the models folder', removed ? '✓' : '!')
            await refreshManagerData()
          } else if (act === 'optimize' && engine) {
            // row 76: the panel toggles under the row
            optimizeOpen = optimizeOpen === engine ? null : engine
            renderManagerDynamic()
          } else if (act === 'copy-step') {
            // row 76: the exact step of an engine purr does not manage
            const text = btn.getAttribute('data-copy') ?? ''
            try {
              await navigator.clipboard.writeText(text)
              const old = btn.textContent
              btn.textContent = 'Copied'
              window.setTimeout(() => { btn.textContent = old }, 1200)
            } catch {
              deps.toast('The step could not be copied', '!')
            }
          } else if (act === 'apply-optimize' && engine) {
            // row 76: Apply on an engine purr manages; the restart runs
            // through the existing stop + start path, the task row shows it
            const settings = deps.getSettings()
            const managed = settings.managedEngine
            const modelId = managed && managed.engine === engine ? managed.modelId ?? undefined : undefined
            // the slot is claimed before the call (like start-model): the
            // restart's first progress events can arrive before the reply
            claimSlot('start-engine', engine, `Apply tuning for ${ENGINE_LABELS[engine]}`, () => btn.click())
            const res = await api.setup.applyOptimize({ engine, ...(modelId ? { modelId } : {}) })
            if (!res.applied || !res.taskId) {
              const i = claims.findIndex((c) => !c.claimed && c.kind === 'start-engine' && c.engine === engine)
              if (i >= 0) claims.splice(i, 1)
            }
            if (res.applied) {
              deps.toast(res.summary ? `${res.summary}; the engine is restarting` : 'Tuning applied; the engine is restarting', '✓')
            } else {
              deps.toast(res.reason ?? 'Apply did nothing', '!')
            }
          } else if (act === 'install-suggestion' && modelId) {
            // row 76: the recommendation, installed through the normal setup
            // flow (setup:download), like every other catalog download
            const suggEngine = (btn.getAttribute('data-sugg-engine') ?? engine) as EngineId | null
            claimSlot('download-model', suggEngine, `Download ${modelId}`, () => btn.click())
            await api.setup.download({ modelId })
          } else if (act === 'tune-model' && modelId && engine) {
            // row 70: panoul Advanced de tuning pentru acest model (cate unul)
            tuningExpanded = tuningExpanded !== null && tuningExpanded.engine === engine && tuningExpanded.modelId === modelId
              ? null
              : { engine, modelId }
            renderManagerDynamic()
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