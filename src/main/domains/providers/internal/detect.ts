/**
 * Detectia serverelor locale + agregarea probei engine.
 * Un port conteaza ca provider doar cand forma raspunsului se potriveste:
 * /api/tags pentru Ollama, /v1/models pentru OpenAI-compatible.
 * Sondele pornesc in paralel, cate 1.5s bucata (PROBE_TIMEOUT_MS).
 */
import { execFile } from 'node:child_process'
import type { ChatChunk, ChatRequest, EngineProbeResult, EndpointStatus, EndpointStatusMap, EndpointTestResult, ModelMeta, ProviderInfo, ProviderKind, ServerInfoResult } from '../../../../shared/contracts/providers'
import { getSettings } from '../../memory/index'
import { autoCoveredBySaved, sameKeyTarget, stripTrailingV1 } from '../../../../shared/settings'
import { applyProbePortOverride, probePortsFromEnv } from '../../../../shared/testProbePorts'
import { presetBaseUrl, presetSpec, type ProviderPreset } from '../../../../shared/providerPresets'
import { fetchJson, probeShape, probeShapeDetailed, PROBE_TIMEOUT_MS, type ProbeCandidate } from './types'
import { listModels as ollamaList } from './ollamaProvider'
import { listModels as openaiList } from './openaiProvider'
import { listModels as anthropicList, ANTHROPIC_VERSION } from './anthropicProvider'
import { listPresetModels } from './presetProvider'
import { mapProviderError } from './providerErrors'
import { streamFor } from './streamFor'

const DEFAULT_CANDIDATES: ProbeCandidate[] = [
  { id: 'auto-ollama', baseUrl: 'http://localhost:11434', label: 'Ollama', detected: 'auto' },
  { id: 'auto-openai', baseUrl: 'http://localhost:1234', label: 'OpenAI-compatible', detected: 'auto' },
  { id: 'auto-openai-8080', baseUrl: 'http://localhost:8080', label: 'OpenAI-compatible', detected: 'auto' },
]

/**
 * Row 21 (README item (b)): switch-ul de test PURR_TEST_NO_AUTO_PROBE=1 cade
 * cele trei candidati default (11434/1234/8080), ca un instanta de test sa
 * vada "niciun provider online" chiar cand un fake al suitei raspunde pe
 * auto-probe. Onorat DOAR impreuna cu PURR_TEST_HIDDEN=1 (modul hidden al
 * suitei runtime); in orice alta rulare este ignorat. Endpoint-urile manuale
 * din setari si PURR_OLLAMA_URL ramand candidati si cu switch-ul pornit.
 */
function noAutoProbe(): boolean {
  return (
    process.env['PURR_TEST_HIDDEN'] === '1' && process.env['PURR_TEST_NO_AUTO_PROBE'] === '1'
  )
}

/**
 * Candidatii: env-ul explicit (Ollama) + porturile cunoscute + endpoint-urile
 * manuale din setari (M5), fara duplicate dupa baseUrl. Forma serverului se
 * decide tot prin sonde (/api/tags vs /v1/models), nu dupa ce a spus userul.
 *
 * Row 39: cand PURR_TEST_PROBE_PORTS suprascrie porturile default (onorat
 * DOAR cu PURR_TEST_HIDDEN=1), doar portul baseUrl-urilor candidati default
 * se muta; id-urile auto ramand auto-ollama / auto-openai / auto-openai-8080
 * (chiar cand auto-openai-8080 nu mai poarta 8080), ca selectedProvider
 * salvat si cheile <provider>::<model> sa continues sa functioneze.
 */
export function candidates(): ProbeCandidate[] {
  const probeMap = probePortsFromEnv(process.env)
  const saved = getSettings().endpoints
  // row 82 part 1: an auto candidate whose server (host + port, no /v1,
  // localhost = 127.0.0.1) a saved or purr-managed connection already names
  // is that connection; it is never probed or listed a second time
  const list: ProbeCandidate[] = noAutoProbe()
    ? []
    : DEFAULT_CANDIDATES.map((c) => ({ ...c, baseUrl: applyProbePortOverride(c.baseUrl, probeMap) }))
      .filter((c) => !autoCoveredBySaved(c.baseUrl, saved))
  const envUrl = process.env['PURR_OLLAMA_URL']
  if (envUrl && !list.some((c) => c.baseUrl === envUrl) && !autoCoveredBySaved(envUrl, saved)) {
    list.unshift({ id: 'auto-ollama-env', baseUrl: envUrl, label: 'Ollama', detected: 'auto' })
  }
  for (const ep of saved) {
    // a preset connection is told apart by its id, not its address: the same
    // preset may be added twice with different keys, and every one shares the
    // documented root (review 1 R5 - the second one was dropped here)
    const dup = ep.preset
      ? list.some((c) => c.id === ep.id)
      : list.some((c) => c.baseUrl === ep.baseUrl && !c.preset)
    if (!dup) {
      list.push({
        id: ep.id,
        baseUrl: ep.baseUrl,
        label: ep.label,
        detected: 'manual',
        ...(ep.preset ? { preset: ep.preset } : {}),
        ...(ep.apiKey ? { apiKey: ep.apiKey } : {}),
      })
    }
  }
  return list
}

/* ---------------- row 51: the preset probes ----------------
   "Checked before launch" (b): the three shape probes of this file
   (probeEndpointStatus for the cards, testEndpoint for the wizard's Test,
   fetchServerInfo for the telemetry panel) branch on the preset FIRST: a
   preset connection is checked only on its models endpoint (OpenRouter's
   Test on GET /key, since /models needs no key), never on /api/tags, a shape
   probe, /health or /props. */

/** The GET headers of a preset endpoint's probe (the auth shape of its wire). */
function presetProbeHeaders(preset: ProviderPreset, apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {}
  if (apiKey) {
    // the Anthropic wire authenticates with x-api-key, never Bearer
    if (preset === 'anthropic') headers['x-api-key'] = apiKey
    else headers['Authorization'] = `Bearer ${apiKey}`
  }
  if (preset === 'anthropic') headers['anthropic-version'] = ANTHROPIC_VERSION
  if (preset === 'openrouter') headers['X-OpenRouter-Title'] = 'purr'
  return headers
}

/** The models list of a preset connection (the lister of its wire shape). */
function listPresetModelsFor(preset: ProviderPreset, baseUrl: string, providerId: string, apiKey?: string): Promise<ModelMeta[]> {
  return preset === 'anthropic' ? anthropicList(baseUrl, providerId, apiKey) : listPresetModels(preset, baseUrl, providerId, apiKey)
}

interface PresetProbeOutcome {
  online: boolean
  /** the HTTP status when the endpoint answered at all; null on a failure */
  status: number | null
  /** true when the request timed out */
  timedOut: boolean
}

/** The models-endpoint check of a preset: GET {root}{testPath ?? modelsPath}
    with the connection's key. Online = a 2xx answer. */
async function probePreset(preset: ProviderPreset, baseUrl: string, apiKey?: string, useTestPath = false): Promise<PresetProbeOutcome> {
  const spec = presetSpec(preset)
  const base = presetBaseUrl(preset, baseUrl, process.env)
  const path = useTestPath && spec.testPath ? spec.testPath : spec.modelsPath
  const timeoutMs = PROBE_TIMEOUT_MS + 500
  let res: Response
  try {
    res = await fetch(`${base}${path}`, {
      headers: presetProbeHeaders(preset, apiKey),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { online: false, status: null, timedOut: /timeout|abort/i.test(msg) }
  }
  return { online: res.ok, status: res.status, timedOut: false }
}

/** Sonda de forma: intoarce kind-ul serverului sau null cand nu este nici Ollama nici OpenAI. */
async function probeKind(baseUrl: string, apiKey?: string): Promise<'ollama' | 'openai' | null> {
  const results = await Promise.all([
    probeShape(`${baseUrl}/api/tags`, apiKey),
    probeShape(`${baseUrl}/v1/models`, apiKey),
  ])
  if (results[0]) return 'ollama'
  if (results[1]) return 'openai'
  return null
}

/** The models of the last engine probe (row 51: the preset telemetry panel
    reads the model from here, never with a request of its own). */
let lastProbeModels: ModelMeta[] = []

/** VRAM total din nvidia-smi (MiB -> GB), cache-uit; null daca comanda esueaza. */
let vramTotalCache: number | null | undefined
function detectVramTotalGb(): Promise<number | null> {
  if (vramTotalCache !== undefined) return Promise.resolve(vramTotalCache)
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { timeout: 2500, windowsHide: true }, (err, stdout) => {
      const first = String(stdout ?? '').split('\n')[0]?.trim()
      const mib = first && !err ? Number.parseFloat(first) : Number.NaN
      vramTotalCache = Number.isFinite(mib) && mib > 0 ? Math.round((mib / 1024) * 10) / 10 : null
      resolve(vramTotalCache)
    })
  })
}

/** Proba completa engine: provideri online, modele reale de la fiecare, VRAM total. */
export async function probeEngine(): Promise<EngineProbeResult> {
  const vramTotalGb = await detectVramTotalGb()
  const probes = await Promise.all(
    candidates().map(async (c) => {
      // row 51 "checked before launch" (b): a preset candidate is checked on
      // its models endpoint only, never on the two shape probes
      if (c.preset) {
        // OpenRouter's /models is public and its list is session-cached, so
        // its liveness is the models endpoint itself; for the other presets
        // the authenticated model list IS the check, so the 5 s refresh sends
        // one request per tick, not two (review 1 R7)
        if (c.preset === 'openrouter') {
          const outcome = await probePreset(c.preset, c.baseUrl, c.apiKey)
          if (!outcome.online) return null
        }
        const kind = presetSpec(c.preset).kind
        const info: ProviderInfo = { ...c, kind, online: true }
        return { info, kind }
      }
      const kind = await withProbeTimeout(c)
      if (!kind) return null
      const info: ProviderInfo = { ...c, kind, online: true }
      return { info, kind }
    }),
  )
  const alive = probes.filter((p): p is { info: ProviderInfo; kind: ProviderKind } => p !== null)

  const modelLists = await Promise.all(
    alive.map(async ({ info }) => {
      try {
        if (info.preset) return await listPresetModelsFor(info.preset, info.baseUrl, info.id, info.apiKey)
      } catch {
        // the preset's model list failed: the connection is not online
        info.online = false
        return [] as ModelMeta[]
      }
      try {
        return info.kind === 'ollama' ? await ollamaList(info.baseUrl, info.id, info.apiKey) : await openaiList(info.baseUrl, info.id, info.apiKey)
      } catch {
        return [] as ModelMeta[]
      }
    }),
  )

  const providers: ProviderInfo[] = alive.map((p) => p.info).filter((p) => p.online)
  const models = modelLists.flat()
  // row 51: the telemetry panel of a preset connection names its model
  // without any request; the last probe's list is what it reads
  lastProbeModels = models
  return {
    providers,
    models,
    online: providers.length > 0,
    ...(vramTotalGb !== null ? { vramTotalGb } : {}),
  }
}

/** Row 85 (F34): the race's timer is cleared once the probe settles (it
    stayed pending 2.3 s per probe). probe is injectable for the unit gate. */
export function withProbeTimeout(
  c: ProbeCandidate,
  probe: (baseUrl: string, apiKey?: string) => Promise<'ollama' | 'openai' | null> = probeKind,
): Promise<'ollama' | 'openai' | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    probe(c.baseUrl, c.apiKey),
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS + 800) }),
  ]).finally(() => clearTimeout(timer))
}

/**
 * Row 46 part 1: the per-endpoint live status for the Connections cards. The
 * shape probe is the engine-picker one (probeShapeDetailed, the same two
 * URLs and the same timeout), sent WITH the endpoint's key; online means one
 * of the two shapes answered, and then the model count comes from the same
 * listModels the engine probe uses. The offline reason is the first rule
 * that matches: a 401/403 anywhere -> 'key rejected'; both probes timed out
 * -> 'timeout'; both got an HTTP answer that was not the engine shape ->
 * 'not an Ollama/OpenAI server'; anything else -> 'unreachable'.
 */
export async function probeEndpointStatus(ep: ProviderInfo): Promise<EndpointStatus> {
  // row 51 "checked before launch" (b): a preset is checked only on its
  // models endpoint, never on /api/tags; the offline reason is the part-6
  // sentence of the status the endpoint answered with
  if (ep.preset) {
    const outcome = await probePreset(ep.preset, ep.baseUrl, ep.apiKey)
    if (outcome.online) {
      let modelCount = 0
      try {
        modelCount = (await listPresetModelsFor(ep.preset, ep.baseUrl, ep.id, ep.apiKey)).length
      } catch {
        modelCount = 0
      }
      return { online: true, modelCount, reason: null }
    }
    if (outcome.timedOut) return { online: false, modelCount: 0, reason: 'timeout' }
    if (outcome.status === null) return { online: false, modelCount: 0, reason: 'unreachable' }
    const spec = presetSpec(ep.preset)
    return {
      online: false,
      modelCount: 0,
      reason: mapProviderError({ status: outcome.status, providerName: spec.providerName }),
    }
  }
  const [tags, models] = await Promise.all([
    probeShapeDetailed(`${ep.baseUrl}/api/tags`, ep.apiKey, 'ollama'),
    probeShapeDetailed(`${ep.baseUrl}/v1/models`, ep.apiKey, 'openai'),
  ])
  if (tags.ok || models.ok) {
    const kind = tags.ok ? 'ollama' : 'openai'
    let modelCount = 0
    try {
      const list = kind === 'ollama'
        ? await ollamaList(ep.baseUrl, ep.id, ep.apiKey)
        : await openaiList(ep.baseUrl, ep.id, ep.apiKey)
      modelCount = list.length
    } catch {
      modelCount = 0
    }
    return { online: true, modelCount, reason: null }
  }
  const offline = { online: false, modelCount: 0 }
  if (tags.reason === 'key rejected' || models.reason === 'key rejected') {
    return { ...offline, reason: 'key rejected' }
  }
  if (tags.reason === 'timeout' && models.reason === 'timeout') {
    return { ...offline, reason: 'timeout' }
  }
  if (tags.status !== null && models.status !== null) {
    return { ...offline, reason: 'not an Ollama/OpenAI server' }
  }
  return { ...offline, reason: 'unreachable' }
}

/** Row 46 part 1: the status map for every manual endpoint, probed in parallel. */
export async function probeAllEndpointStatuses(): Promise<EndpointStatusMap> {
  const endpoints = getSettings().endpoints
  const entries = await Promise.all(
    endpoints.map(async (ep) => [ep.id, await probeEndpointStatus(ep)] as const),
  )
  return Object.fromEntries(entries)
}

/** Row 57 part 5b: the key stored for a connection id, for the Edit
    wizard's Test when the user typed no new key: only when the tested
    target is the connection's own (the same preset, or the same origin), so
    the stored key never goes to an address the renderer chose. */
export function storedKeyFor(providerId: unknown, address: string, preset?: ProviderPreset): string | undefined {
  if (typeof providerId !== 'string' || providerId === '') return undefined
  const ep = getSettings().endpoints.find((e) => e.id === providerId)
  if (!ep || !ep.apiKey) return undefined
  return sameKeyTarget(ep, { baseUrl: address, ...(preset ? { preset } : {}) }) ? ep.apiKey : undefined
}

/**
 * Row 49 part 5: the wizard's Test button. The same two shape probes as
 * probeEndpointStatus (with the key the user typed), at the address with any
 * trailing /v1 stripped (the wizard shows the stripped address too). Online:
 * the shape that answered plus the models it lists (contextLength kept only
 * when the server reports it). Offline: the same short reasons as the cards.
 */
export async function testEndpoint(address: string, apiKey?: string, preset?: ProviderPreset): Promise<EndpointTestResult> {
  const key = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : undefined
  // row 51 part 8: a cloud tile's Test calls the models endpoint with the key
  // (OpenRouter: GET /key, since /models needs no key) - never the two shape
  // probes, and never the trailing-/v1 strip (row 49 part 2 applies only to
  // non-preset kinds); the wizard shows 'Connected - N models' or the part-6
  // words of the status the endpoint answered with
  if (preset) {
    // the key goes only to the preset's documented root, whatever address
    // the renderer sent (review 1 R6: the key is never sent to another host)
    const root = presetSpec(preset).root
    const outcome = await probePreset(preset, root, key, true)
    if (outcome.online) {
      let list: { name: string; contextLength?: number }[] = []
      try {
        const metas = await listPresetModelsFor(preset, root, 'wizard-test', key)
        // row 75: the wizard's pick cards need to know which ids the key's
        // own list carries (preListed), and the name / price where reported
        list = metas.map((m) => ({
          name: m.name,
          ...(m.contextLength !== undefined ? { contextLength: m.contextLength } : {}),
          ...(m.preListed ? { preListed: true } : {}),
          ...(m.displayName ? { displayName: m.displayName } : {}),
          ...(m.pricing ? { pricing: m.pricing } : {}),
        }))
      } catch {
        list = []
      }
      return { online: true, reason: null, kind: presetSpec(preset).kind, models: list }
    }
    let reason: string
    if (outcome.timedOut) reason = 'timeout'
    else if (outcome.status === null) reason = 'unreachable'
    else {
      const spec = presetSpec(preset)
      reason = mapProviderError({ status: outcome.status, providerName: spec.providerName })
    }
    return { online: false, reason, kind: null, models: [] }
  }
  const base = stripTrailingV1(address.trim())
  const [tags, models] = await Promise.all([
    probeShapeDetailed(`${base}/api/tags`, key, 'ollama'),
    probeShapeDetailed(`${base}/v1/models`, key, 'openai'),
  ])
  if (tags.ok || models.ok) {
    const kind = tags.ok ? 'ollama' : 'openai'
    let list: { name: string; contextLength?: number }[] = []
    try {
      const metas: ModelMeta[] = kind === 'ollama'
        ? await ollamaList(base, 'wizard-test', key)
        : await openaiList(base, 'wizard-test', key)
      list = metas.map((m) => ({ name: m.name, ...(m.contextLength !== undefined ? { contextLength: m.contextLength } : {}) }))
    } catch {
      list = []
    }
    return { online: true, reason: null, kind, models: list }
  }
  let reason: string
  if (tags.reason === 'key rejected' || models.reason === 'key rejected') reason = 'key rejected'
  else if (tags.reason === 'timeout' && models.reason === 'timeout') reason = 'timeout'
  else if (tags.status !== null && models.status !== null) reason = 'not an Ollama/OpenAI server'
  else reason = 'unreachable'
  return { online: false, reason, kind: null, models: [] }
}

/** A JSON GET that answers null on any failure (the server may not have it). */
async function tryJson(url: string, apiKey?: string): Promise<Record<string, unknown> | null> {
  try {
    const body = await fetchJson(url, 2500, apiKey)
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Row 49 part 7: what the server itself reports, for the telemetry panel of a
 * REMOTE connection (the local one keeps the VRAM/KV block). Ollama: /api/ps
 * (the loaded models and the VRAM each holds, size_vram in bytes). OpenAI
 * servers: /health (Basalt/Strata: model, max_context, loaded) and /props
 * (llama.cpp: model_path, n_ctx, slots), merged; plain labels only.
 */
export async function fetchServerInfo(baseUrl: string, kind: ProviderKind, providerId?: string, model?: string): Promise<ServerInfoResult> {
  // row 51 "checked before launch" (b): a preset connection's telemetry panel
  // shows provider and model WITHOUT any request - no /health, no /props, no
  // shape probe. The model is the connection's selected one when the renderer
  // knows it, else the first model of the last engine probe.
  const presetEp = typeof providerId === 'string'
    ? getSettings().endpoints.find((e) => e.id === providerId)
    : undefined
  if (presetEp?.preset) {
    const spec = presetSpec(presetEp.preset)
    const probed = lastProbeModels.find((m) => m.providerId === presetEp.id)
    const value = typeof model === 'string' && model.trim() ? model.trim() : probed?.name
    const fields: { label: string; value: string }[] = [{ label: 'Provider', value: spec.label }]
    if (value) fields.push({ label: 'Model', value })
    return { address: presetEp.baseUrl, fields }
  }
  // the key of a keyed connection (llama.cpp --api-key, Basalt, Strata) is
  // resolved here from the settings by the connection id; it never comes
  // from the renderer. Audit 55 F3: when the id names a stored connection,
  // the request goes to THAT connection's address, never to the one the
  // renderer sent (the key is never sent to another host, as the preset
  // Test already does - review 1 R6); an id with no stored connection
  // (an auto-detected server) gets no key at all.
  const address = stripTrailingV1((presetEp ? presetEp.baseUrl : baseUrl).trim())
  const key = presetEp?.apiKey
  const fields: { label: string; value: string }[] = []
  const push = (label: string, value: unknown): void => {
    if (value === undefined || value === null || value === '') return
    fields.push({ label, value: String(value) })
  }
  if (kind === 'ollama') {
    const ps = await tryJson(`${address}/api/ps`, key)
    const models = Array.isArray(ps?.models) ? (ps?.models as Record<string, unknown>[]) : []
    for (const m of models) {
      const name = typeof m.name === 'string' ? m.name : null
      if (!name) continue
      const vram = typeof m.size_vram === 'number' && m.size_vram > 0 ? m.size_vram : 0
      push(name, vram > 0 ? `${(vram / 1e9).toFixed(1)} GB VRAM` : 'loaded')
    }
    return { address, fields }
  }
  const [health, props] = await Promise.all([tryJson(`${address}/health`, key), tryJson(`${address}/props`, key)])
  push('Model', health?.model ?? props?.model_path ?? props?.model)
  push('Context', health?.max_context ?? props?.n_ctx)
  if (health?.loaded !== undefined) push('Loaded', health.loaded === true ? 'yes' : health.loaded === false ? 'no' : String(health.loaded))
  push('Slots', props?.total_slots ?? props?.n_slots)
  return { address, fields }
}

/** Dispatch-ul cererii catre providerul indicat de req.providerId. */
export async function startChat(req: ChatRequest, send: (chunk: ChatChunk) => void): Promise<void> {
  const resolved = await resolveProviderFor(req.providerId)
  if ('offline' in resolved) {
    // audit 55 F4: the selected connection did not answer; the request is
    // never rerouted to another host with another key
    send({ requestId: req.requestId, done: true, error: `${resolved.offline} is not answering, check that the server is running` })
    return
  }
  const target = resolved.provider
  if (!target) {
    send({ requestId: req.requestId, done: true, error: `Unknown provider: ${req.providerId}` })
    return
  }
  // row 33: startChat trece si el prin helper, ca guard-ul grep sa permita
  // un singur importator al streamChat-urilor din adaptere (cheia vine de acolo)
  await streamFor(target, req, send)
}

/**
 * The provider a chat request goes to. Audit 55 F4 + F6: when the id names a
 * known connection, only THAT connection is checked (one shape probe for a
 * local server, none for a cloud preset, whose own chat request reports a
 * bad key or an outage in the row-51 words) - no full probe and no model
 * listing of every provider before each message, and no silent reroute when
 * it is offline. Only an id that no connection has any more (a deleted one)
 * still falls back to the first online provider, so the request does not
 * die on a dead id.
 */
async function resolveProviderFor(providerId: string): Promise<{ provider: ProviderInfo | null } | { offline: string }> {
  const c = candidates().find((x) => x.id === providerId)
  if (c) {
    if (c.preset) return { provider: { ...c, kind: presetSpec(c.preset).kind, online: true } }
    const kind = await withProbeTimeout(c)
    return kind ? { provider: { ...c, kind, online: true } } : { offline: c.label }
  }
  const probe = await probeEngine()
  return { provider: probe.providers[0] ?? null }
}

export { stopChat } from './types'