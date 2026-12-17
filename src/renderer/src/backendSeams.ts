/* ============================================================
   Purr - row 83: the typed seams of the settings redesign.

   Row 84 (merged) gives the backend of three mockup features:
   "Open purr when you log in" (Settings.openAtLogin, a normal
   switch in About), "Start <engine> when purr opens"
   (Settings.engineStartOnOpen) and the model search
   (setup:model-search). This module maps them for the UI.

   The setup API getter is the one place the AI section and the
   server controls read window.purr.setup through: in the hidden
   test mode only (the preload exposes win.isVisible only with
   PURR_TEST_HIDDEN=1), a test may lay a fake over it
   (window.__purrTestSetup) to drive states no test machine has
   (an engine on, a model loading); the real app never reads it.
   ============================================================ */
import type { EngineId, HardwareReport, LocalModelInfo, ModelSearchResult, ModelSearchRow, ModelSource, PurrApi } from '../../shared/contracts/types'
import type { Settings } from '../../shared/settings'
import { engineStartsOnOpen } from '../../shared/engineBoot'

type SetupApi = PurrApi['setup']

/** true only in the hidden test mode (the preload adds isVisible there only) */
export function hiddenTestMode(): boolean {
  return typeof (window.purr.win as { isVisible?: unknown }).isVisible === 'function'
}

/** The setup API the AI section and the server controls use. */
export function setupApi(): SetupApi {
  const real = window.purr.setup
  if (!hiddenTestMode()) return real
  const fake = (window as unknown as { __purrTestSetup?: Partial<SetupApi> }).__purrTestSetup
  if (!fake || typeof fake !== 'object') return real
  return { ...real, ...fake } as SetupApi
}

/* ---------------- Start <engine> when purr opens (row 84) ---------------- */

export interface EngineAutostartState {
  editable: boolean
  on: boolean
  reason: string
}

/** Settings.engineStartOnOpen (a missing key = on, engineStartsOnOpen). */
export function engineAutostart(engine: EngineId, map: Settings['engineStartOnOpen'] | undefined): EngineAutostartState {
  const on = engineStartsOnOpen(map, engine)
  return {
    editable: true,
    on,
    reason: on ? 'purr starts this engine when it opens.' : 'purr leaves this engine off when it opens; start it here or in the chat.',
  }
}

/* ---------------- Model search (row 84: setup:model-search) ---------------- */

/** One search result as the Change model page shows it. */
export interface ModelSearchView {
  id: string
  name: string
  engine: EngineId
  sizeBytes: number
  /** where it comes from, in plain words ("purr's list", "Hugging Face · owner/repo") */
  source: string
  fits: boolean
  /** "Fits your PC" / "Too large for 24 GB" / "Fit unknown" */
  fitText: string
  /** main's plain-words verdict (why it does not fit, what was not read) */
  needText: string
  installed: boolean
  /** what setup:download takes; null when purr cannot download it */
  download: { modelId: string } | { custom: ModelSource } | null
}

function gb(mib: number): string {
  return `${Math.max(1, Math.round(mib / 1024))} GB`
}

function sourceText(r: ModelSearchRow): string {
  if (r.source.kind === 'hf' && r.id.startsWith('hf:')) return `Hugging Face · ${r.source.repo}`
  if (r.source.kind === 'strata') return "purr's list (Strata)"
  return "purr's list"
}

/** The machine's largest memory budget (the "Too large for N GB" figure). */
function memoryGb(hw: HardwareReport | null): string {
  if (!hw) return ''
  const vram = Math.max(0, ...hw.gpus.map((g) => g.vramMiB))
  const total = Math.max(vram, hw.unifiedMiB ?? hw.totalRamMiB)
  return total > 0 ? gb(total) : ''
}

/** Main's model search (catalog, Strata packs, Hugging Face GGUF) mapped for
    the page; `note` says when the Hub part did not answer. */
export async function searchModels(query: string, ctx: { hardware: HardwareReport | null; models: LocalModelInfo[]; machine: string }): Promise<{ rows: ModelSearchView[]; note: string }> {
  const q = query.trim()
  if (!q) return { rows: [], note: '' }
  let res: ModelSearchResult
  try {
    res = await setupApi().search({ query: q })
  } catch (e) {
    return { rows: [], note: e instanceof Error ? e.message : 'The search did not answer' }
  }
  const mem = memoryGb(ctx.hardware)
  const rows = res.rows.map((r): ModelSearchView => {
    const installed = ctx.models.some((m) => m.id === r.id && m.downloaded)
    const fits = r.fits === 'fits'
    const fitText = r.fits === 'fits' ? `Fits your ${ctx.machine}` : r.fits === 'too-large' ? (mem ? `Too large for ${mem}` : 'Too large') : 'Fit unknown'
    const needText = r.fits === 'too-large' && r.needsMiB > 0 ? `needs about ${gb(r.needsMiB)} of memory` : (r.fits === 'fits' ? '' : r.reason)
    const download = !r.downloadable ? null : r.id.startsWith('hf:') ? { custom: r.source } : { modelId: r.id }
    return { id: r.id, name: r.name, engine: r.engine, sizeBytes: r.sizeBytes, source: sourceText(r), fits, fitText, needText, installed, download }
  })
  return { rows, note: res.note ?? '' }
}

/** What the search box says it searches. */
export function searchScopeText(machine: string): string {
  return `Searches purr's list, the Strata model list and Hugging Face (GGUF). Each result says if it fits your ${machine}.`
}
