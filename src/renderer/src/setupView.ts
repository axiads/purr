/* ============================================================
   Purr - row 21 (setup design §7): the first-run wizard
   (#setupModal, three steps: Your machine / Installing / Ready).
   Row 83 moved the Engines & models manager into Settings > AI
   (aiSection.ts); openManager opens that section.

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
import { ENGINE_LABELS, buildWizardPlan, canTune, engineHasModels, modelActions, type PlanStep } from './setupPlan'
import { openSettingsAt } from './settingsView'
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

type Mode = 'wizard'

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
  /** row 70 (partea 2): tuning-ul de lansare - preview-ul (linia simpla +
      panoul Advanced) pentru recomandarea selectionata (wizard) si pentru
      randul de model extins (manager); overrides-urile sunt tinute de main
      per engine + model (<enginesDir>/tuning.json) */
  let tuningPreview: EngineTuningPreview | null = null
  let tuningAdvancedOpen = false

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
      renderStep1()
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
        : '<div class="summary-box"><span style="font-size:12px;color:var(--text-2);">No recommendation fits this machine; use Settings > AI > Add an engine to pick one yourself.</span></div>'}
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
    // owner 2026-12-17: the option fields are the dropdown component like
    // everywhere else in the app; the native select left here was the last
    // one. The root carries the select's data attributes and its value, and
    // fires a bubbling change, so the save below keeps working as before.
    for (const sel of [...container.querySelectorAll<HTMLSelectElement>('select[data-tuning-key]')]) {
      const dd = createDropdown({
        ariaLabel: sel.getAttribute('aria-label') ?? 'Tuning',
        options: [...sel.options].map((o) => ({ value: o.value, label: o.textContent ?? o.value })),
        value: sel.value,
      })
      for (const attr of [...sel.attributes]) if (attr.name.startsWith('data-')) dd.setAttribute(attr.name, attr.value)
      sel.replaceWith(dd)
    }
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
          if (mode === 'wizard' && step === 2) advancePlan()
        })
      } else if (p.phase === 'done' && mode === 'wizard' && step === 2 && planIndex >= 0) {
        // the wizard plan moves on when a step finishes; a failed or cancelled
        // step waits for its Retry instead
        advancePlan()
      }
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
    // row 83: the Engines & models manager is Settings > AI now
    if (isOpen()) setOpen(null)
    openSettingsAt('ai')
  }

  // Escape closes the modal, like the other overlays
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && isOpen()) setOpen(null)
  })

  api.setup.onProgress(onProgress)

  return {
    maybeOpenFirstRunWizard,
    openWizard,
    openManager,
    close: () => setOpen(null),
    isOpen,
  }
}