/**
 * Row 76: the 'Optimize' panel's findings and the report assembly.
 *
 * The findings are pure functions of what the engine itself reported
 * (engineSettings.ts reads the documented endpoints); the assembly probes
 * the documented default ports of the engines the user already runs and
 * never scans processes beyond the port probes the existing setup detection
 * already does (setup/internal/engines.ts detectEngines).
 *
 * Two rows feed it (both on main):
 *  - row 73 (speed-estimates) owns every speed number: estimateSpeedFor
 *    delegates to its estimateSpeed over the sourced table, and a finding
 *    carries a number only when that table has a basis (row 76: 'Speeds
 *    from the row 73 estimator only; no number without a basis');
 *  - row 70 (engine-auto-tuning) owns the launch settings 'Apply' writes:
 *    tunedLaunchFor is its tuningPreviewFor (hardware + model + the user's
 *    saved overrides), and the restart is the normal start, which launches
 *    with those tuned settings and measures the warm-up speed.
 */
import type {
  ApplyOptimizeResult, CatalogModel, EngineId, EngineStatus, HardwareReport,
  OptimizeEngineEntry, OptimizeFinding, OptimizeReport, OptimizeSuggestion, Recommendation, SpeedEstimate,
} from '../../../../shared/contracts/setup'
import { applyProbePortOverride, probePortsFromEnv } from '../../../../shared/testProbePorts'
import {
  identifyServer, isLoopbackUrl, readSettingsFor, type EngineSettingsSnapshot, type LoadedModelSnapshot, type ServerKind,
} from './engineSettings'
import { hasRtx30Series, isBasaltSupported, isBlackwellNvidia, isStrataSupported, modelTooLargeReason, ownerRuleWhy, recommend } from './recommend'
import { readFileSync } from 'node:fs'
import { loadCatalog } from './catalog'
import { estimateSpeed } from './speedEstimate'
import { tuningPreviewFor } from './tuning'
import { formatSpeed } from '../../../../shared/speedText'
import { catalogIdForServed } from './installed'
import { offloadEngineFindings, offloadSummary, readBasaltOffload, readStrataOffload, type OffloadSnapshot, type OffloadTuneTarget } from './offload'

/** Row 76: 'purr's agent needs at least 16k' context (the row's example
 *  finding); the constant the small-context finding compares against. */
export const AGENT_MIN_CONTEXT_TOKENS = 16384

/** The plain words of an Apply with nothing to apply (row 70 tunes nothing
 *  for this engine, e.g. vLLM). */
export const APPLY_TUNING_UNAVAILABLE = 'purr has no tuned settings for this engine'

/** Row 73: the speed basis of an engine + catalog model on this machine,
 *  from the sourced table (speedEstimate.ts); undefined when the table has
 *  no basis, and then no finding carries a number. */
export function estimateSpeedFor(hardware: HardwareReport, engine: EngineId, model: CatalogModel | null): SpeedEstimate | undefined {
  if (!model) return undefined
  return estimateSpeed(hardware, engine, model) ?? undefined
}

/** Row 70: what 'Apply' launches an engine purr manages with: the tuned
 *  settings of tuning.ts for this hardware, model and the user's saved
 *  overrides (the same preview the Advanced panel shows). undefined when
 *  row 70 tunes nothing for the engine (vLLM runs the repository the user
 *  gives it), so Apply never restarts for nothing. */
export interface TunedLaunchSettings {
  /** the one plain line ('Tuned for RTX 3090, 24 GB: full GPU, 32k context') */
  summary: string
}

export function tunedLaunchFor(
  engine: EngineId,
  hardware: HardwareReport,
  model: CatalogModel | null,
  overrides: Record<string, string> = {},
): TunedLaunchSettings | undefined {
  if (engine === 'vllm') return undefined
  const preview = tuningPreviewFor(engine, hardware, model, overrides)
  if (preview.line.includes('nothing tuned')) return undefined
  return { summary: preview.line }
}

/* ---------------- the findings (pure) ---------------- */

/** The gain clause of a finding, only when row 73 gives a basis: the
 *  figure and where it comes from (measured or estimated). */
function speedClause(basis: SpeedEstimate | undefined, where: string): string {
  if (!basis) return ''
  const kind = basis.basis === 'measured' ? 'measured' : 'estimated'
  return ` (${formatSpeed(basis)} ${where}, ${kind}; source: ${basis.source})`
}

/**
 * Row 76 example: 'The model is split between GPU and RAM (60% on GPU): a
 * smaller quant would fit fully and run about 2-3x faster'. The GPU
 * percentage is measured (Ollama /api/ps size_vram over size). No source
 * gives a multiplier for 'this model, partly offloaded' versus 'a smaller
 * one fully on the GPU', so the sentence names no multiplier; when the row 71
 * recommendation fits the GPU and row 73 has a basis for it, its speed is
 * named instead (a number with a source).
 */
export function offloadFindings(models: LoadedModelSnapshot[], suggestion?: OptimizeSuggestion): OptimizeFinding[] {
  const out: OptimizeFinding[] = []
  for (const m of models) {
    if (m.sizeBytes <= 0 || m.sizeVramBytes <= 0 || m.sizeVramBytes >= m.sizeBytes) continue
    const pct = Math.floor((m.sizeVramBytes / m.sizeBytes) * 100)
    if (pct >= 100) continue
    const alt = suggestion?.fit === 'gpu' && suggestion.speed
      ? `; ${suggestion.label} fits your GPU fully${speedClause(suggestion.speed, 'on your GPU')}`
      : ''
    out.push({
      kind: 'partial-offload',
      text: `The model ${m.name} is split between GPU and RAM (${pct}% on GPU): a smaller quant would fit fully and run faster${alt}`,
    })
  }
  return out
}

/** The exact step of a small-context finding, per engine, each quoted from
 *  the engine's own docs (the citations live in engineSettings.ts). */
function contextStep(engineId: string): OptimizeFinding['step'] {
  switch (engineId) {
    case 'ollama':
      return {
        label: 'Set OLLAMA_CONTEXT_LENGTH before starting Ollama (in the Ollama app: the context length slider in its settings)',
        copyText: 'OLLAMA_CONTEXT_LENGTH=16384 ollama serve',
        source: 'Ollama docs (docs/faq.mdx, docs/context-length.mdx): OLLAMA_CONTEXT_LENGTH sets the default context window',
      }
    case 'llamacpp':
      return {
        label: 'Start llama-server with --ctx-size 16384',
        copyText: '--ctx-size 16384',
        source: 'llama.cpp tools/server/README.md: -c, --ctx-size N sets the prompt context',
      }
    case 'lmstudio':
      return {
        label: 'In LM Studio, open the model\'s load settings and raise Context Length to 16384',
        copyText: 'Context Length: 16384',
        source: 'LM Studio docs (1_developer/2_rest/list.md): the loaded instance config field context_length',
      }
    case 'strata':
      // Niko1221/Strata docs/TERMINAL_LAUNCH.md, Flags: '--context SIZE |
      // 32k, 64k, 128k, 256k or a number of tokens'
      return {
        label: 'Start Strata with a larger context: strata launch ... --context 32k',
        copyText: '--context 32k',
        source: 'Strata docs/TERMINAL_LAUNCH.md (Flags): --context SIZE',
      }
    case 'vllm':
      return {
        label: 'Start vLLM with --max-model-len 16384',
        copyText: '--max-model-len 16384',
        source: 'vLLM CLI (vllm/engine/arg_utils.py): --max-model-len',
      }
    default:
      return undefined
  }
}

/**
 * Row 76 example: 'Context is 2048 tokens: purr's agent needs at least 16k,
 * raise it'. Shown when the engine reports a context below the agent's need;
 * the step (env var, flag or menu) is what purr shows for an engine it does
 * not manage, and 'Apply' carries it for an engine purr manages (row 70).
 */
export function contextFinding(
  engineId: string,
  contextTokens: number | null,
  managed: boolean,
  maxContextTokens: number | null = null,
): OptimizeFinding | null {
  if (contextTokens === null || contextTokens >= AGENT_MIN_CONTEXT_TOKENS) return null
  // a model whose own maximum is below the need cannot be raised by a
  // setting: the finding says so and offers no step (Switch model does)
  if (maxContextTokens !== null && maxContextTokens < AGENT_MIN_CONTEXT_TOKENS) {
    return {
      kind: 'small-context',
      text: `Context is ${contextTokens} tokens and this model supports at most ${maxContextTokens}: purr's agent needs at least 16k, use a model with a longer context`,
    }
  }
  const step = contextStep(engineId)
  return {
    kind: 'small-context',
    text: `Context is ${contextTokens} tokens: purr's agent needs at least 16k, raise it`,
    // purr never edits an engine it does not manage: those get the step;
    // an engine purr manages gets Apply (row 70 sizes the context)
    ...(step && !managed ? { step } : {}),
    ...(managed ? { apply: true } : {}),
  }
}

/**
 * Row 76 example: 'Flash attention is off'. Only LM Studio reports the
 * state per loaded instance (docs list.md, config.flash_attention); Ollama
 * and llama.cpp have no endpoint for it, so purr never claims it there
 * rather than guess.
 */
export function flashAttentionFinding(models: LoadedModelSnapshot[], managed: boolean): OptimizeFinding | null {
  const off = models.some((m) => m.flashAttention === false)
  if (!off) return null
  return {
    kind: 'flash-attention',
    text: 'Flash attention is off',
    step: {
      label: 'In LM Studio, enable Flash Attention in the model\'s load settings',
      copyText: 'flash_attention: true',
      source: 'LM Studio docs (1_developer/2_rest/list.md): the loaded instance config field flash_attention',
    },
    ...(managed ? { apply: true } : {}),
  }
}

/**
 * Row 76 example: 'A faster engine exists for your GPU: Strata on RTX 30
 * series (about X tok/s, source)'. The rule is the owner's 2026-12-16 one
 * (row 71, recommend.ts): RTX 30 series -> Strata, RTX 50 (Blackwell) ->
 * Basalt. The figure is the row 73 estimate of the model the row 71
 * recommendation picks for that engine on this machine (recs, recommend()
 * output); without a basis the sentence carries no number.
 */
export function fasterEngineFinding(engineId: string, hardware: HardwareReport, recs: Recommendation[] = []): OptimizeFinding | null {
  const target: EngineId | null = hasRtx30Series(hardware) ? 'strata' : isBlackwellNvidia(hardware) ? 'basalt' : null
  if (!target || target === engineId) return null
  if (target === 'strata' && !isStrataSupported(hardware)) return null
  if (target === 'basalt' && !isBasaltSupported(hardware)) return null
  const why = ownerRuleWhy(target, hardware)
  if (!why) return null
  const rec = recs.find((r) => r.engine === target)
  const speed = rec?.speed
  const clause = rec && speed ? speedClause(speed, `on your GPU with ${rec.model.label}`) : ''
  return {
    kind: 'faster-engine',
    text: `A faster engine exists for your GPU: ${why}${clause}`,
  }
}

/**
 * Row 82 part 3: drafting (MTP) is off where the model supports it. Strata:
 * the user's saved launch override for the model purr launched sets
 * '--mtp off' or '--drafting off' (TERMINAL_LAUNCH.md, Flags: '--mtp on|off
 * ... Default: on', '--drafting auto|mtp|dflash2|off'); docs/MAC.md: 'The
 * output with MTP is the same as without it, token for token'. Basalt: the
 * config purr wrote sets 'spec' 0 or 1 (docs/configuration/index.md,
 * Drafting: '`0` or `1` turns it off'; the default is on for every pack purr
 * ships). Only for an engine purr manages: purr reads its own launch.
 */
export function draftingOffFinding(engineId: string, off: boolean): OptimizeFinding | null {
  if (!off) return null
  if (engineId === 'strata') {
    return {
      kind: 'drafting-off',
      text: 'MTP drafting is turned off in purr\'s launch settings for this model: the answers are the same with it on, and usually faster',
      step: {
        label: 'Open Tune for this model and set MTP back to on (or Reset)',
        copyText: '--mtp on',
        source: 'Strata docs/TERMINAL_LAUNCH.md (Flags): --mtp on|off, default on',
      },
    }
  }
  if (engineId === 'basalt') {
    return {
      kind: 'drafting-off',
      text: 'Drafting is turned off (spec 0 or 1) in purr\'s Basalt config: the output is exactly the same with it on',
      step: {
        label: 'Open Tune for this model and clear the spec override (or Reset)',
        copyText: 'spec: 8',
        source: 'Basalt docs/configuration/index.md (Drafting): spec, 0 or 1 turns it off',
      },
    }
  }
  return null
}

/** Row 82 part 3: the model the engine serves does not fit this machine
 *  (the row 71 fit rule, the same words as the 'Too large' list). */
export function tooLargeFinding(model: CatalogModel | null, hardware: HardwareReport): OptimizeFinding | null {
  if (!model) return null
  const why = modelTooLargeReason(model, hardware)
  if (!why) return null
  return { kind: 'model-too-large', text: `${model.label} does not fit this machine: ${why.replace(/^Too large: /, '').replace(/\.$/, '')}. A smaller model runs faster` }
}

/** Row 82 part 3: what purr's own Basalt config says (the file purr wrote,
 *  engineCommands.ts buildBasaltConfig): 'max-context' (default 8192,
 *  docs/configuration/index.md 'Context and KV cache') and 'spec'. */
export function readBasaltConfig(path: string): { contextTokens: number; spec: number | null } | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { models?: unknown }
    const entry = Array.isArray(raw.models) ? (raw.models[0] as Record<string, unknown> | undefined) : undefined
    if (!entry || typeof entry !== 'object') return null
    const ctx = typeof entry['max-context'] === 'number' ? entry['max-context'] : 8192
    const spec = typeof entry['spec'] === 'number' ? entry['spec'] : null
    return { contextTokens: ctx, spec }
  } catch {
    return null
  }
}

/* ---------------- the report assembly ---------------- */

/** The documented default ports purr probes for the engines the user
 *  already runs (each cited in engineSettings.ts): LM Studio 1234, the
 *  vLLM docs' serving address 8000, and 8080 (the port the existing
 *  detection already probes; a llama.cpp server without the Strata signal
 *  is identified there by its /props shape). Ollama 11434 is probed by the
 *  setup detection itself. */
export const DEFAULT_OPTIMIZE_PORTS = [1234, 8000, 8080]

export interface OptimizeReportInput {
  /** the setup detection's engine statuses (detectEngines + runner registry) */
  engines: EngineStatus[]
  hardware: HardwareReport
  catalog?: CatalogModel[]
  /** extra loopback base URLs to identify (the manual endpoints of settings) */
  extraBaseUrls?: string[]
  /** default: DEFAULT_OPTIMIZE_PORTS; the tests pass [] and their fakes */
  defaultPorts?: number[]
  /** row 82: what purr knows of the engines it manages - the catalog id of
   *  the model each serves, the drafting state of its own launch, the
   *  Basalt config it wrote */
  managedInfo?: Partial<Record<EngineId, {
    catalogId?: string | null
    draftingOff?: boolean
    basaltConfigPath?: string
    /** the launch settings saved now for catalogId (setup:tuning:set), so an
     *  offload finding's Apply saves them plus its change */
    overrides?: Record<string, string>
  }>>
  /** row 82: catalog ids already on disk (the offer then says Use) */
  installedIds?: string[]
  /** the API key of purr's own connection to a server (settings endpoints),
   *  sent on the Strata / Basalt metrics reads; undefined: none */
  apiKeyFor?: (baseUrl: string) => string | undefined
}

/** The offload part of a Strata / Basalt entry: the summary line, the
 *  findings, the note when nothing could be read. target: the model purr
 *  launches there (its Apply saves the launch settings), else null. */
function applyOffload(entry: OptimizeEngineEntry, snap: OffloadSnapshot | null | undefined, target: OffloadTuneTarget | null): void {
  if (snap === undefined) return
  if (snap === null) {
    if (!entry.note) entry.note = `${entry.label} did not answer its metrics endpoints`
    return
  }
  const line = offloadSummary(snap)
  if (line) entry.offloadSummary = line
  entry.findings.push(...offloadEngineFindings(snap, target))
  if (snap.note && !entry.note) entry.note = snap.note
}

const ENGINE_LABELS: Record<string, string> = {
  ollama: 'Ollama',
  llamacpp: 'llama.cpp',
  strata: 'Strata',
  basalt: 'Basalt',
  vllm: 'vLLM',
  lmstudio: 'LM Studio',
  openai: 'OpenAI-compatible server',
}

/** The managed flag of an engine status: purr manages what it installed or
 *  started (the same rule the Stop button follows, engineRow.ts). */
function isManaged(e: EngineStatus): boolean {
  return e.installed === 'purr' || e.startedByPurr === true
}

function suggestionFrom(recs: Recommendation[], loadedIds: ReadonlySet<string> = new Set(), installedIds: ReadonlySet<string> = new Set()): OptimizeSuggestion | undefined {
  // row 82 part 2: Optimize never suggests the model an engine already serves
  const rec = recs.find((r) => !loadedIds.has(r.model.id))
  if (!rec) return undefined
  return {
    ...(installedIds.has(rec.model.id) ? { installed: true } : {}),
    modelId: rec.model.id,
    label: rec.model.label,
    engine: rec.engine,
    reason: rec.reason,
    fit: rec.fit,
    ...(rec.speed ? { speed: rec.speed } : {}),
  }
}

/** The findings of one snapshot, per engine kind. */
function findingsFor(
  entry: { id: string; managed: boolean },
  snapshot: EngineSettingsSnapshot,
  hardware: HardwareReport,
  recs: Recommendation[],
): OptimizeFinding[] {
  const out: OptimizeFinding[] = []
  // the partial GPU/RAM split is what Ollama's /api/ps size_vram shows
  if (entry.id === 'ollama') out.push(...offloadFindings(snapshot.models, suggestionFrom(recs)))
  // the context: per loaded model where the engine reports one, else the
  // server-wide figure (llama.cpp /props)
  const seen = new Set<number>()
  for (const m of snapshot.models) {
    if (m.contextTokens === null || seen.has(m.contextTokens)) continue
    seen.add(m.contextTokens)
    const f = contextFinding(entry.id, m.contextTokens, entry.managed, m.maxContextTokens ?? null)
    if (f) out.push(f)
  }
  if (snapshot.contextTokens !== null) {
    const f = contextFinding(entry.id, snapshot.contextTokens, entry.managed)
    if (f) out.push(f)
  }
  const fa = flashAttentionFinding(snapshot.models, entry.managed)
  if (fa) out.push(fa)
  const fe = fasterEngineFinding(entry.id, hardware, recs)
  if (fe) out.push(fe)
  return out
}

/**
 * Row 76 part 1: the whole report. One entry per engine the detection found
 * running or installed, plus one entry per external local server purr
 * identifies on the documented default ports (LM Studio and friends) and on
 * the manual loopback endpoints of the settings. An engine that is not
 * running has no endpoint to read: its entry says so and keeps the 'Switch
 * model' offer.
 */
export async function buildOptimizeReport(input: OptimizeReportInput): Promise<OptimizeReport> {
  const { engines, hardware } = input
  const catalog = input.catalog ?? loadCatalog()
  const recs: Recommendation[] = recommend({ hardware, engines, catalog })
  const entries: OptimizeEngineEntry[] = []
  const coveredBaseUrls = new Set<string>()
  const info = input.managedInfo ?? {}
  const installedIds = new Set(input.installedIds ?? [])
  // the snapshots first: the loaded models decide the suggestion (row 82)
  const snapshots = new Map<string, EngineSettingsSnapshot | 'failed'>()
  const offloads = new Map<string, OffloadSnapshot | null>()
  const loadedIds = new Set<string>()
  // Strata / Basalt offload reads (read-only GETs), side by side
  await Promise.all(engines.map(async (e) => {
    if (!e.running || !e.baseUrl || (e.id !== 'strata' && e.id !== 'basalt')) return
    const key = input.apiKeyFor?.(e.baseUrl)
    const read = e.id === 'strata' ? readStrataOffload : readBasaltOffload
    offloads.set(e.id, await read(e.baseUrl, key).catch(() => null))
  }))
  for (const e of engines) {
    const known = info[e.id]?.catalogId
    if (known && e.running) loadedIds.add(known)
    if (!e.running || !e.baseUrl || e.id === 'basalt') continue
    const kind: ServerKind = e.id === 'ollama' ? 'ollama' : e.id === 'llamacpp' ? 'llamacpp' : e.id === 'vllm' ? 'vllm' : e.id === 'strata' ? 'strata' : 'openai'
    try {
      const snap = await readSettingsFor(kind, e.baseUrl)
      snapshots.set(e.id, snap)
      for (const name of [...snap.models.map((m) => m.name), ...(snap.modelName ? [snap.modelName] : [])]) {
        const id = catalogIdForServed(e.id, name, catalog)
        if (id) loadedIds.add(id)
      }
    } catch {
      snapshots.set(e.id, 'failed')
    }
  }
  const suggestion = suggestionFrom(recs, loadedIds, installedIds)

  // 1. the engines the setup detection knows (running or installed)
  for (const e of engines) {
    if (e.installed === 'none' && !e.running) continue
    const managed = isManaged(e)
    const entry: OptimizeEngineEntry = {
      id: e.id,
      label: ENGINE_LABELS[e.id] ?? e.id,
      running: e.running,
      installed: e.installed,
      managed,
      ...(e.baseUrl ? { baseUrl: e.baseUrl } : {}),
      findings: [],
      ...(suggestion ? { suggestion } : {}),
    }
    const mi = info[e.id]
    const servedModel = (id: string | null | undefined): CatalogModel | null => (id ? catalog.find((m) => m.id === id) ?? null : null)
    if (e.running && e.id === 'basalt') {
      // row 82 part 3: Basalt's settings are the config purr wrote (its
      // /health carries no context); an unmanaged Basalt has none to read
      if (e.baseUrl) coveredBaseUrls.add(e.baseUrl)
      const cfg = mi?.basaltConfigPath ? readBasaltConfig(mi.basaltConfigPath) : null
      if (cfg) {
        const ctx = contextFinding('basalt', cfg.contextTokens, managed)
        if (ctx) entry.findings.push(ctx)
        const d = draftingOffFinding('basalt', cfg.spec !== null && cfg.spec <= 1)
        if (d) entry.findings.push(d)
      } else {
        entry.note = 'purr did not start this Basalt server, so it has no config of it to read'
      }
      const big = tooLargeFinding(servedModel(mi?.catalogId), hardware)
      if (big) entry.findings.push(big)
      // the model purr launches on its own Basalt: Apply saves its settings
      const target: OffloadTuneTarget | null = managed && mi?.catalogId
        ? { engine: 'basalt', modelId: mi.catalogId, overrides: mi.overrides ?? {} }
        : null
      applyOffload(entry, offloads.get('basalt'), target)
      const fe = fasterEngineFinding(e.id, hardware, recs)
      if (fe) entry.findings.push(fe)
      if (mi?.catalogId) {
        const m = servedModel(mi.catalogId)
        if (m) entry.loadedModel = m.label
      }
    } else if (e.running && e.baseUrl) {
      coveredBaseUrls.add(e.baseUrl)
      const snapshot = snapshots.get(e.id)
      if (snapshot && snapshot !== 'failed') {
        entry.findings = findingsFor({ id: e.id, managed }, snapshot, hardware, recs)
        if (snapshot.note) entry.note = snapshot.note
        const served = snapshot.modelName ?? snapshot.models[0]?.name ?? null
        if (served) entry.loadedModel = served
        const servedId = served ? catalogIdForServed(e.id, served, catalog) : null
        if (e.id === 'strata') {
          const d = draftingOffFinding('strata', managed && mi?.draftingOff === true && (!mi.catalogId || !servedId || mi.catalogId === servedId))
          if (d) entry.findings.push(d)
          // the model purr launched is the one Strata serves (a `strata:<id>`
          // model has no catalog id to compare; the same rule as above)
          const target: OffloadTuneTarget | null = managed && mi?.catalogId && (!servedId || mi.catalogId === servedId)
            ? { engine: 'strata', modelId: mi.catalogId, overrides: mi.overrides ?? {} }
            : null
          applyOffload(entry, offloads.get('strata'), target)
        }
        if (e.id === 'strata' || e.id === 'llamacpp') {
          const big = tooLargeFinding(servedModel(servedId ?? mi?.catalogId), hardware)
          if (big) entry.findings.push(big)
        }
      } else {
        entry.note = 'The engine did not answer its settings endpoint'
      }
    } else if (!e.running) {
      entry.note = 'Not running: start the engine for purr to read its settings'
    }
    entries.push(entry)
  }

  // 2. the external local servers: the documented default ports + the
  // manual loopback endpoints. In the hidden test mode only the ports the
  // test maps through PURR_TEST_PROBE_PORTS are probed (the suite never
  // reaches a real default port); production probes all of them.
  const probeMap = probePortsFromEnv(process.env)
  const hidden = process.env['PURR_TEST_HIDDEN'] === '1'
  const candidates: string[] = []
  for (const port of input.defaultPorts ?? DEFAULT_OPTIMIZE_PORTS) {
    const base = `http://127.0.0.1:${port}`
    // the hidden test mode probes only the ports the test maps through
    // PURR_TEST_PROBE_PORTS: a test never reaches a real default port
    if (hidden && (!probeMap || !probeMap.has(String(port)))) continue
    const url = applyProbePortOverride(base, probeMap)
    if (!coveredBaseUrls.has(url)) candidates.push(url)
  }
  for (const url of input.extraBaseUrls ?? []) {
    if (isLoopbackUrl(url) && !coveredBaseUrls.has(url)) candidates.push(url)
  }
  const seenUrls = new Set<string>()
  for (const url of candidates) {
    if (seenUrls.has(url)) continue
    seenUrls.add(url)
    let kind: ServerKind | null
    try {
      kind = await identifyServer(url)
    } catch {
      kind = null
    }
    // Ollama belongs to the detection (11434 is its documented port); a
    // server that does not answer any documented shape is not a row here
    if (!kind || kind === 'ollama') continue
    const snapshot = await readSettingsFor(kind, url).catch(() => null)
    // the external id carries the address, so it never collides with the
    // detection's engine rows (an external llama.cpp on 8080 is not the
    // purr-managed llama.cpp engine)
    const id = `${kind}@${url}`
    const findings = snapshot ? findingsFor({ id: kind, managed: false }, snapshot, hardware, recs) : []
    entries.push({
      id,
      label: ENGINE_LABELS[kind] ?? kind,
      running: true,
      installed: 'none',
      managed: false,
      baseUrl: url,
      findings,
      ...(suggestion ? { suggestion } : {}),
      ...(snapshot?.note ? { note: snapshot.note } : {}),
    })
  }

  return { engines: entries }
}

/** The Apply result of an engine purr manages: row 70's tunedLaunchFor
 *  decides whether there is anything to write; the restart itself is the
 *  existing stop + start path, so the progress dialog shows it. */
export interface ApplyDeps {
  hardware: HardwareReport
  running: boolean
  /** true when purr manages the engine (installed or started by purr): the
   *  Apply boundary of the row - an engine purr does not manage never gets
   *  an Apply, its step with the copy button is what the panel shows */
  managed: boolean
  tuningFor: (engine: EngineId, hardware: HardwareReport, modelId: string | null) => TunedLaunchSettings | undefined
  /** the restart (stop + start with visible progress); the tests record it */
  restart: (engine: EngineId, modelId: string | null) => Promise<ApplyOptimizeResult>
}

export async function applyOptimizeFor(engine: EngineId, deps: ApplyDeps, modelId?: string): Promise<ApplyOptimizeResult> {
  // row 76 (3): an engine purr does not manage never gets an Apply; purr
  // never edits its config, the panel shows the exact step instead
  if (!deps.managed) return { applied: false, reason: 'purr does not manage this engine; follow the step shown instead' }
  // row 70: the tuned settings for this hardware + model (+ the user's
  // saved overrides); the normal start launches with exactly these, so the
  // restart below is what applies them
  const tuned = deps.tuningFor(engine, deps.hardware, modelId ?? null)
  if (!tuned) return { applied: false, reason: APPLY_TUNING_UNAVAILABLE }
  if (!deps.running) return { applied: false, reason: 'The engine is not running; start it first' }
  const res = await deps.restart(engine, modelId ?? null)
  return res.applied ? { ...res, summary: tuned.summary } : res
}