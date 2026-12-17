/**
 * Row 76 part 1: the current settings of an engine the user already runs,
 * read from that engine's own documented endpoints only, read-only. purr
 * never writes to an engine it does not manage and never scans processes:
 * these are the same HTTP shapes the existing engine probe already talks to
 * (providers/internal/detect.ts fetchServerInfo reads /api/ps and /props the
 * same way). Every endpoint and field below is cited from the engine's
 * official docs, fetched and checked on 2026-12-16:
 *
 *  - Ollama GET /api/ps: 'List running models', models[] with name, model,
 *    size, size_vram (bytes) and context_length ('Context length for the
 *    running model'): https://github.com/ollama/ollama/blob/main/docs/
 *    openapi.yaml, schema Ps and the /api/ps example (docs/api.md, 'List
 *    Running Models', shows the same fields without context_length, which
 *    older servers omit). POST /api/show with {model} (ShowRequest, 'model'
 *    is the only required field; same openapi.yaml): model_info carries
 *    '<general.architecture>.context_length', the model's own maximum (e.g.
 *    'llama.context_length', 'gemma4.context_length'), and parameters carries
 *    a 'num_ctx N' line when the model sets one. The running context comes
 *    from /api/ps; /api/show is read only when /api/ps does not carry it
 *    (num_ctx) and for the model's maximum.
 *    OLLAMA_CONTEXT_LENGTH / OLLAMA_FLASH_ATTENTION / OLLAMA_KV_CACHE_TYPE
 *    (https://github.com/ollama/ollama/blob/main/docs/faq.mdx) and the app's
 *    context length slider (docs/context-length.mdx, 'Setting context
 *    length'). No endpoint reports the flash-attention state (the FAQ: Ollama
 *    uses it automatically when the backend supports it), so purr never
 *    claims it for Ollama.
 *  - llama.cpp GET /props: default_generation_settings.n_ctx, model_path and
 *    total_slots (https://github.com/ggml-org/llama.cpp/blob/master/tools/
 *    server/README.md, section 'GET /props'; n_ctx is documented under
 *    default_generation_settings only, so no other place is read); GET /slots: the slots array
 *    with a per-slot n_ctx (same file, 'GET /slots'). Flags quoted in the
 *    steps: -c/--ctx-size N (README, '--ctx-size'), -fa/--flash-attn
 *    (README, '--flash-attn', default 'auto').
 *  - LM Studio GET /api/v1/models (its documented REST API): models[] with
 *    type, key, display_name, max_context_length and loaded_instances[].
 *    config with context_length, flash_attention and offload_kv_cache_to_gpu
 *    (https://github.com/lmstudio-ai/docs/blob/main/1_developer/2_rest/
 *    list.md); the server's default address is http://localhost:1234
 *    (same repo, 1_developer/2_rest/quickstart.md: 'By default, the server
 *    is available at http://localhost:1234'). Its OpenAI-compatible
 *    /v1/models is the shape the existing provider probe already accepts.
 *  - vLLM GET /v1/models: the OpenAI-compatible model list; vLLM adds
 *    max_model_len to every model card
 *    (https://github.com/vllm-project/vllm/blob/main/vllm/entrypoints/
 *    openai/models/serving.py, the ModelCard build around max_model_len;
 *    server docs: https://github.com/vllm-project/vllm/blob/main/docs/
 *    serving/online_serving/openai_compatible_server.md, served at
 *    http://localhost:8000/v1 in the docs' example). The CLI flag quoted in
 *    the step is --max-model-len
 *    (https://github.com/vllm-project/vllm/blob/main/vllm/engine/arg_utils.py,
 *    the model_group.add_argument('--max-model-len', ...) line).
 */
import { fetchJson, PROBE_TIMEOUT_MS } from '../../providers/pure'

/** One loaded model as the engine itself reports it. */
export interface LoadedModelSnapshot {
  name: string
  /** total size in bytes; 0 when the endpoint does not report it */
  sizeBytes: number
  /** bytes held in VRAM; 0 when not reported or fully on the CPU */
  sizeVramBytes: number
  /** the running context window in tokens; null when not reported */
  contextTokens: number | null
  /** the model's own maximum context (Ollama /api/show model_info), null
   *  when unknown: a running context below the need that the model cannot
   *  exceed is a model problem, not a setting */
  maxContextTokens?: number | null
  /** flash attention of the loaded instance; null when the engine does not
   *  report it (Ollama and llama.cpp have no endpoint for it) */
  flashAttention: boolean | null
}

/** What one engine reports about its current settings. */
export interface EngineSettingsSnapshot {
  models: LoadedModelSnapshot[]
  /** the server-wide context (llama.cpp /props n_ctx), null when unknown */
  contextTokens: number | null
  /** the model name the server reports (llama.cpp model_path), null when
   *  unknown */
  modelName: string | null
  /** plain words about what could not be read */
  note?: string
}

/** The server kinds purr identifies by their own documented shapes. */
export type ServerKind = 'ollama' | 'llamacpp' | 'lmstudio' | 'vllm' | 'openai' | 'strata'

/** A JSON POST with the probe timeout (Ollama /api/show is a POST). */
async function postJson(url: string, body: unknown, timeoutMs = PROBE_TIMEOUT_MS): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs + 500),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/** A JSON GET that answers null on any failure (the server may not have it). */
async function tryGet(url: string): Promise<Record<string, unknown> | null> {
  try {
    const body = await fetchJson(url, PROBE_TIMEOUT_MS + 1000)
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Ollama: GET /api/ps (loaded models + size_vram) and POST /api/show
 *  (the context of each loaded model). Cited above, docs/api.md. */
export async function readOllamaSettings(baseUrl: string): Promise<EngineSettingsSnapshot> {
  const ps = await tryGet(`${baseUrl}/api/ps`)
  const list = Array.isArray(ps?.models) ? (ps!.models as unknown[]) : []
  const models: LoadedModelSnapshot[] = []
  // at most the first four loaded models: a read of the panel, not a crawl
  for (const raw of list.slice(0, 4)) {
    if (!isRecord(raw)) continue
    const name = str(raw.model) ?? str(raw.name)
    if (!name) continue
    // openapi.yaml Ps.context_length: the context of the running model
    let contextTokens = num(raw.context_length)
    let maxContextTokens: number | null = null
    try {
      // openapi.yaml ShowRequest: {model} is the documented body
      const show = (await postJson(`${baseUrl}/api/show`, { model: name })) as Record<string, unknown> | null
      const info = isRecord(show?.model_info) ? (show!.model_info as Record<string, unknown>) : null
      const arch = str(info?.['general.architecture'])
      if (arch) maxContextTokens = num(info?.[`${arch}.context_length`])
      if (contextTokens === null && typeof show?.parameters === 'string') {
        // an older server without Ps.context_length: the model's own num_ctx
        // parameter, when it sets one (docs/api.md, the parameters text)
        const m = /^\s*num_ctx\s+(\d+)\s*$/m.exec(show.parameters)
        if (m) contextTokens = Number(m[1])
      }
    } catch {
      // the model stays listed with what /api/ps gave
    }
    models.push({
      name,
      sizeBytes: num(raw.size) ?? 0,
      sizeVramBytes: num(raw.size_vram) ?? 0,
      contextTokens,
      maxContextTokens,
      flashAttention: null,
    })
  }
  return {
    models,
    contextTokens: null,
    modelName: null,
    ...(ps === null ? { note: 'Ollama did not answer /api/ps' } : {}),
  }
}

/** llama.cpp: GET /props (n_ctx, model_path) and, when /props carries no
 *  n_ctx, GET /slots (the per-slot n_ctx). Cited above, server README. */
export async function readLlamaCppSettings(baseUrl: string): Promise<EngineSettingsSnapshot> {
  const props = await tryGet(`${baseUrl}/props`)
  // the README documents n_ctx under default_generation_settings only
  const gen = isRecord(props?.default_generation_settings) ? (props!.default_generation_settings as Record<string, unknown>) : null
  let contextTokens = num(gen?.n_ctx)
  let modelName = str(props?.model_path)
  // the README example is a relative path ('../models/Meta-Llama-3.1-8B...');
  // a Windows model_path can carry backslashes, both are split
  if (modelName) modelName = modelName.split(/[/\\]/).pop() || modelName
  if (contextTokens === null) {
    const slots = await tryGet(`${baseUrl}/slots`)
    if (Array.isArray(slots)) {
      for (const slot of slots as unknown[]) {
        if (isRecord(slot)) {
          contextTokens = num(slot.n_ctx)
          if (contextTokens !== null) break
        }
      }
    }
  }
  return {
    models: [],
    contextTokens,
    modelName,
    ...(props === null ? { note: 'llama.cpp did not answer /props' } : {}),
  }
}

/** LM Studio: GET /api/v1/models (its documented REST API); the loaded
 *  instances carry the context length and the flash-attention state.
 *  Cited above, lmstudio-ai/docs 1_developer/2_rest/list.md. */
export async function readLmStudioSettings(baseUrl: string): Promise<EngineSettingsSnapshot> {
  const body = await tryGet(`${baseUrl}/api/v1/models`)
  const list = Array.isArray(body?.models) ? (body!.models as unknown[]) : []
  const models: LoadedModelSnapshot[] = []
  for (const raw of list) {
    if (!isRecord(raw)) continue
    if (raw.type !== undefined && raw.type !== 'llm') continue
    const instances = Array.isArray(raw.loaded_instances) ? (raw.loaded_instances as unknown[]) : []
    const name = str(raw.display_name) ?? str(raw.key)
    if (!name) continue
    const maxCtx = num(raw.max_context_length)
    for (const inst of instances) {
      if (!isRecord(inst)) continue
      const cfg = isRecord(inst.config) ? (inst.config as Record<string, unknown>) : null
      models.push({
        name,
        sizeBytes: num(raw.size_bytes) ?? 0,
        sizeVramBytes: 0,
        contextTokens: num(cfg?.context_length),
        maxContextTokens: maxCtx,
        flashAttention: typeof cfg?.flash_attention === 'boolean' ? (cfg!.flash_attention as boolean) : null,
      })
    }
    // a model that is not loaded has no running settings: its
    // max_context_length is what it supports, not what is set, so it is
    // never a finding
  }
  return {
    models,
    contextTokens: null,
    modelName: null,
    ...(body === null ? { note: 'LM Studio did not answer /api/v1/models' } : {}),
  }
}

/** vLLM: GET /v1/models; vLLM adds max_model_len to every model card.
 *  Cited above, vllm serving.py + the OpenAI-compatible server docs. */
export async function readVllmSettings(baseUrl: string): Promise<EngineSettingsSnapshot> {
  const body = await tryGet(`${baseUrl}/v1/models`)
  const list = Array.isArray(body?.data) ? (body!.data as unknown[]) : []
  const models: LoadedModelSnapshot[] = []
  for (const raw of list.slice(0, 4)) {
    if (!isRecord(raw)) continue
    const name = str(raw.id)
    if (!name) continue
    models.push({ name, sizeBytes: 0, sizeVramBytes: 0, contextTokens: num(raw.max_model_len), flashAttention: null })
  }
  return {
    models,
    contextTokens: null,
    modelName: null,
    ...(body === null ? { note: 'vLLM did not answer /v1/models' } : {}),
  }
}

/** Row 82 part 3: Strata - GET /health ("service": "strata", "model",
 *  "max_context", "loaded") and GET /v1/models (the loaded model only, with
 *  max_model_len / context_length): Niko1221/Strata docs/DETAILS.md 'Using
 *  it' (the endpoint table and 'Metadata') and the /health example of
 *  the Strata README 'Hosts, ports, access'. */
export async function readStrataSettings(baseUrl: string): Promise<EngineSettingsSnapshot> {
  const [health, body] = await Promise.all([tryGet(`${baseUrl}/health`), tryGet(`${baseUrl}/v1/models`)])
  const list = Array.isArray(body?.data) ? (body!.data as unknown[]) : []
  const first = list.find(isRecord)
  const name = str(first?.id) ?? str(health?.model)
  const ctx = num(first?.max_model_len) ?? num(first?.context_length) ?? num(health?.max_context)
  const models: LoadedModelSnapshot[] = name
    ? [{ name, sizeBytes: 0, sizeVramBytes: 0, contextTokens: ctx, flashAttention: null }]
    : []
  return {
    models,
    contextTokens: null,
    modelName: name,
    ...(health === null && body === null ? { note: 'Strata did not answer /health or /v1/models' } : {}),
    ...(health !== null && health.loaded === false ? { note: 'Strata has no model loaded right now (it loads on the next request)' } : {}),
  }
}

/** The readers per engine kind, for the report assembly. */
export function readSettingsFor(kind: ServerKind, baseUrl: string): Promise<EngineSettingsSnapshot> {
  switch (kind) {
    case 'ollama':
      return readOllamaSettings(baseUrl)
    case 'llamacpp':
      return readLlamaCppSettings(baseUrl)
    case 'lmstudio':
      return readLmStudioSettings(baseUrl)
    case 'vllm':
      return readVllmSettings(baseUrl)
    case 'strata':
      return readStrataSettings(baseUrl)
    default:
      // a plain OpenAI-compatible server: the models endpoint is all there is
      return readVllmSettings(baseUrl)
  }
}

/**
 * Row 76 part 1: which engine a local server is, decided by its own
 * documented shapes (the same idea as the provider probe in
 * providers/internal/detect.ts, extended with the row 76 endpoints). The
 * most specific shape wins: Ollama /api/ps, LM Studio /api/v1/models,
 * llama.cpp /props, vLLM /v1/models with max_model_len, else a plain
 * OpenAI-compatible server.
 */
export async function identifyServer(baseUrl: string): Promise<ServerKind | null> {
  const [ps, lms, props, models] = await Promise.all([
    tryGet(`${baseUrl}/api/ps`),
    tryGet(`${baseUrl}/api/v1/models`),
    tryGet(`${baseUrl}/props`),
    tryGet(`${baseUrl}/v1/models`),
  ])
  if (ps && Array.isArray(ps.models)) return 'ollama'
  if (lms && Array.isArray(lms.models)) {
    const first = (lms.models as unknown[]).find(isRecord)
    // the documented LM Studio shape: a models[] of entries with key /
    // loaded_instances (list.md); a bare array without those fields is not
    // treated as LM Studio
    if (first && (first.key !== undefined || first.loaded_instances !== undefined || first.display_name !== undefined)) return 'lmstudio'
  }
  if (props && (props.model_path !== undefined || isRecord(props.default_generation_settings))) return 'llamacpp'
  if (models && Array.isArray(models.data)) {
    const data = models.data as unknown[]
    if (data.some((m) => isRecord(m) && num(m.max_model_len) !== null)) return 'vllm'
    if (data.length > 0) return 'openai'
  }
  return null
}

/** A loopback URL (localhost / 127.0.0.1 / ::1): the optimize reads stay on
 *  this machine, like the telemetry panel's local rule (row 49 part 7). */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}