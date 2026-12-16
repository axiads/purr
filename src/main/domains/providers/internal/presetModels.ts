/* Refactor C2: the model lists of the OpenAI-family presets, moved verbatim from presetProvider.ts. */
import type { ModelMeta } from '../../../../shared/contracts/providers'
import { DEEPSEEK_PRELISTED_MODELS, OPENAI_PRELISTED_MODELS, OPENAI_SKIP_MODEL_RE, presetBaseUrl, presetSpec, type PreListedModel, type ProviderPreset } from '../../../../shared/providerPresets'
import { isFamilyPreset } from './presetBodies'

/* ---------------- the model lists ---------------- */

interface RawFamilyModel {
  id?: unknown
  name?: unknown
  context_length?: unknown
  context_window?: unknown
  max_output_tokens?: unknown
  top_provider?: { context_length?: unknown; max_completion_tokens?: unknown }
  architecture?: { input_modalities?: unknown }
  supported_parameters?: unknown
  input_modalities?: unknown
  pricing?: { prompt?: unknown; completion?: unknown }
}

function finitePositive(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
}

/** The pricing fields of the real OpenRouter shape are decimal STRINGS
    ("0.000003"); a numeric string counts, anything else does not. */
function priceValue(v: unknown): number | undefined {
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
    const n = Number(v)
    return n > 0 ? n : undefined
  }
  return finitePositive(v)
}

/** The per-token price shown per 1M tokens, without the float dust of
    0.0000004 * 1e6. */
function roundPer1M(perToken: number): number {
  return Math.round(perToken * 1e6 * 1e6) / 1e6
}

function modalitiesOf(m: RawFamilyModel): string[] {
  const fromArch = m.architecture?.input_modalities
  const fromTop = m.input_modalities
  const arr = Array.isArray(fromArch) ? fromArch : Array.isArray(fromTop) ? fromTop : []
  return arr.filter((x): x is string => typeof x === 'string')
}

/** The pre-listed entries first, then the server's own ids that are chat
    models and not already pre-listed (row 51 part 2). */
function preListed(
  prelist: readonly PreListedModel[],
  rest: ModelMeta[],
  providerId: string,
  contextSource: 'preset',
): ModelMeta[] {
  const taken = new Set(rest.map((m) => m.name))
  const out: ModelMeta[] = []
  for (const p of prelist) {
    if (taken.has(p.id)) continue
    out.push({
      name: p.id,
      providerId,
      sizeBytes: 0,
      ...(p.contextLength !== undefined ? { contextLength: p.contextLength, contextSource } : {}),
      // row 75: not in this key's /models, so never a pick card
      preListed: true,
    })
  }
  // row 75: a listed id the table knows keeps the table's window when the
  // server reports none (OpenAI's /models never does), so a recommended
  // pick the account lists is not left without a context window
  const known = new Map(prelist.map((p) => [p.id, p.contextLength]))
  const enriched = rest.map((m) => {
    const ctx = known.get(m.name)
    return m.contextLength === undefined && ctx !== undefined ? { ...m, contextLength: ctx, contextSource } : m
  })
  return out.concat(enriched)
}

/** The OpenRouter model list, cached per app session (row 51 part 5: "cached
    per app session"; the status refresh must not hit the network every tick).
    The supported_parameters of every entry are kept next to it: the chat body
    gates its reasoning/sampling fields on them. */
export const openRouterCache = new Map<string, { key?: string; metas: ModelMeta[]; supported: Map<string, string[]> }>()

export async function listPresetModels(
  preset: ProviderPreset,
  baseUrl: string,
  providerId: string,
  apiKey?: string,
): Promise<ModelMeta[]> {
  if (!isFamilyPreset(preset)) throw new Error(`listPresetModels: ${preset} is not an OpenAI-family preset`)
  const spec = presetSpec(preset)
  const base = presetBaseUrl(preset, baseUrl, process.env)
  if (preset === 'openrouter') {
    const cached = openRouterCache.get(base)
    if (cached && cached.key === (apiKey ?? '')) {
      // the session cache holds the list as the FIRST caller made it; the
      // providerId belongs to the CALLER (the wizard's Test lists with a
      // throw-away id), so the cached metas are rewritten with it, never
      // returned with the id they were made under
      return cached.metas.map((m) => ({ ...m, providerId }))
    }
  }
  const headers: Record<string, string> = {}
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
  if (preset === 'openrouter') headers['X-OpenRouter-Title'] = 'purr'
  const res = await fetch(`${base}${spec.modelsPath}`, { headers, signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = (await res.json()) as { data?: RawFamilyModel[] }
  const entries = (body.data ?? []).filter((m): m is RawFamilyModel & { id: string } => typeof m.id === 'string' && m.id.length > 0)

  if (preset === 'openai') {
    // GET /models has no context window (row 51 part 2): the pre-listed table
    // first, then the other ids minus the embedding/moderation/image/audio ones
    const rest = entries
      .filter((m) => !OPENAI_SKIP_MODEL_RE.test(m.id))
      .map((m) => ({ name: m.id, providerId, sizeBytes: 0 }))
    return preListed(OPENAI_PRELISTED_MODELS, rest, providerId, 'preset')
  }

  if (preset === 'deepseek') {
    // GET /models gives context_window, max_output_tokens, input_modalities
    // (row 51 part 4); the two current models are pre-listed ('deepseek-chat'
    // and 'reasoner' were retired 2026-07-24)
    const rest = entries.map((m) => {
      const contextLength = finitePositive(m.context_window)
      return {
        name: m.id,
        providerId,
        sizeBytes: 0,
        ...(contextLength !== undefined ? { contextLength, contextSource: 'server' as const } : {}),
        ...(finitePositive(m.max_output_tokens) !== undefined
          ? { maxOutputTokens: finitePositive(m.max_output_tokens) }
          : {}),
        ...(modalitiesOf(m).includes('image') ? { vision: true } : {}),
      }
    })
    return preListed(DEEPSEEK_PRELISTED_MODELS, rest, providerId, 'preset')
  }

  // openrouter: id, name, context_length (else top_provider.context_length),
  // top_provider.max_completion_tokens, architecture.input_modalities,
  // supported_parameters, pricing
  const supported = new Map<string, string[]>()
  const metas = entries.map((m) => {
    const contextLength = finitePositive(m.context_length) ?? finitePositive(m.top_provider?.context_length)
    const params = Array.isArray(m.supported_parameters)
      ? m.supported_parameters.filter((x): x is string => typeof x === 'string')
      : undefined
    if (params) supported.set(m.id, params)
    const prompt = priceValue(m.pricing?.prompt)
    const completion = priceValue(m.pricing?.completion)
    return {
      name: m.id,
      ...(typeof m.name === 'string' && m.name.length > 0 ? { displayName: m.name } : {}),
      providerId,
      sizeBytes: 0,
      ...(contextLength !== undefined ? { contextLength, contextSource: 'server' as const } : {}),
      ...(finitePositive(m.top_provider?.max_completion_tokens) !== undefined
        ? { maxOutputTokens: finitePositive(m.top_provider?.max_completion_tokens) }
        : {}),
      ...(modalitiesOf(m).includes('image') ? { vision: true } : {}),
      ...(prompt !== undefined && completion !== undefined
        ? { pricing: { prompt: roundPer1M(prompt), completion: roundPer1M(completion) } }
        : {}),
    }
  })
  openRouterCache.set(base, { key: apiKey, metas, supported })
  return metas
}

/** The supported_parameters of an OpenRouter model (the session cache). */
export function openRouterSupported(preset: ProviderPreset, baseUrl: string, model: string): string[] | undefined {
  if (preset !== 'openrouter') return undefined
  const base = presetBaseUrl(preset, baseUrl, process.env)
  return openRouterCache.get(base)?.supported.get(model)
}
