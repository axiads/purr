// Model controls (row 13 / model controls design section 1.1): the single pure
// module with the config types, the presets, the per-model normalization and
// the resolution rules. Pure by contract: no imports at all, so it is safe for
// main, preload and renderer alike.

/** The four reasoning levels (plan section 1.1). */
export type ReasoningLevel = 'off' | 'low' | 'medium' | 'high'

/** The enumerated reasoning levels, in the order the UI shows them. */
export const REASONING_LEVELS: readonly ReasoningLevel[] = ['off', 'low', 'medium', 'high']

/** True when the value is one of the enumerated reasoning levels. */
export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return typeof value === 'string' && (REASONING_LEVELS as readonly string[]).includes(value)
}

/**
 * The sampling controls (plan section 1.1). Every field optional: undefined
 * means "do not send the field, the server default applies".
 */
export interface SamplingParams {
  temperature?: number // 0..2
  topP?: number // >0..1
  topK?: number // integer 0..1000
  minP?: number // 0..1
  repeatPenalty?: number // 0.5..2
  presencePenalty?: number // -2..2
  seed?: number // integer 0..2147483647
}

/**
 * Per-model configuration (plan section 1.1). key is the stable identity of a
 * model entry, built only by modelKey(); the renderer keys its selections by
 * the same key. Every field except key is optional: a missing field means
 * "no override, probe and defaults apply".
 */
export interface ModelConfig {
  key: string
  contextWindow?: number // 512..1048576, overrides the probed window
  maxOutputTokens?: number // 64..131072
  agentTurnTokens?: number // 512..65536
  reasoning?: ReasoningLevel // the model's default reasoning level
  sampling?: SamplingParams
}

/** How many model configs a settings file may hold (plan sections 1.1, 7). */
export const MAX_MODEL_CONFIGS = 50

/** A sampling preset (plan section 1.1). */
export interface SamplingPreset {
  id: 'server' | 'precise' | 'balanced' | 'creative'
  label: string
  params: SamplingParams
}

/** The four presets (plan section 1.1). 'server' sends nothing. */
export const SAMPLING_PRESETS: readonly SamplingPreset[] = [
  { id: 'server', label: 'Server default', params: {} },
  { id: 'precise', label: 'Precise', params: { temperature: 0.2, topP: 0.9 } },
  { id: 'balanced', label: 'Balanced', params: { temperature: 0.7, topP: 0.9 } },
  { id: 'creative', label: 'Creative', params: { temperature: 1.0, topP: 0.95 } },
]

/** The stable identity of a model entry (plan section 1.1). */
export function modelKey(providerId: string, modelName: string): string {
  return `${providerId}::${modelName}`
}

// Range checks, shared by normalizeModelConfig and the wire body builders: the
// renderer's ChatRequest is not trusted (row 13 clarification (c)), so the
// builders validate with the same rules as the settings normalizer.

/** True when the value is a finite number inside [min, max]. */
export function inNumberRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

/** True when the value is an integer inside [min, max]. */
export function inIntRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/** True when the value is a valid contextWindow (plan section 1.1). */
export function isValidContextWindow(value: unknown): value is number {
  return inIntRange(value, 512, 1048576)
}

/**
 * Keep only the sampling fields that are numbers inside the section 1.1
 * ranges; out-of-range or mistyped fields are dropped, never clamped.
 */
export function sanitizeSampling(raw: unknown): SamplingParams {
  const out: SamplingParams = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const src = raw as Record<string, unknown>
  if (inNumberRange(src['temperature'], 0, 2)) out.temperature = src['temperature']
  if (typeof src['topP'] === 'number' && Number.isFinite(src['topP']) && src['topP'] > 0 && src['topP'] <= 1) out.topP = src['topP']
  if (inIntRange(src['topK'], 0, 1000)) out.topK = src['topK']
  if (inNumberRange(src['minP'], 0, 1)) out.minP = src['minP']
  if (inNumberRange(src['repeatPenalty'], 0.5, 2)) out.repeatPenalty = src['repeatPenalty']
  if (inNumberRange(src['presencePenalty'], -2, 2)) out.presencePenalty = src['presencePenalty']
  if (inIntRange(src['seed'], 0, 2147483647)) out.seed = src['seed']
  return out
}

/** True when the raw sampling object holds at least one valid field. */
function hasValidSamplingField(raw: unknown): boolean {
  return Object.keys(sanitizeSampling(raw)).length > 0
}

/**
 * Normalize one raw model config (plan sections 1.1, 7). Non-objects and
 * entries without a usable key become null. Every out-of-range or mistyped
 * field is dropped, the rest is kept; unknown keys are dropped.
 */
export function normalizeModelConfig(raw: unknown): ModelConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const src = raw as Record<string, unknown>
  const key = typeof src['key'] === 'string' ? src['key'] : ''
  if (!key) return null
  const cfg: ModelConfig = { key }
  if (isValidContextWindow(src['contextWindow'])) cfg.contextWindow = src['contextWindow']
  if (inIntRange(src['maxOutputTokens'], 64, 131072)) cfg.maxOutputTokens = src['maxOutputTokens']
  if (inIntRange(src['agentTurnTokens'], 512, 65536)) cfg.agentTurnTokens = src['agentTurnTokens']
  if (isReasoningLevel(src['reasoning'])) cfg.reasoning = src['reasoning']
  if (src['sampling'] && typeof src['sampling'] === 'object' && !Array.isArray(src['sampling']) && hasValidSamplingField(src['sampling'])) {
    cfg.sampling = sanitizeSampling(src['sampling'])
  }
  return cfg
}

/**
 * Normalize a whole modelConfigs list (plan sections 1.1, 7): entries that do
 * not normalize are dropped, duplicates collapse by key (last wins), and the
 * result is capped at MAX_MODEL_CONFIGS, keeping the first ones.
 */
export function normalizeModelConfigs(raw: unknown): ModelConfig[] {
  if (!Array.isArray(raw)) return []
  const byKey = new Map<string, ModelConfig>()
  for (const item of raw) {
    const cfg = normalizeModelConfig(item)
    if (cfg) byKey.set(cfg.key, cfg)
  }
  return [...byKey.values()].slice(0, MAX_MODEL_CONFIGS)
}

/** What a request will actually carry (plan section 1.1). */
export interface ResolvedParams {
  reasoning: ReasoningLevel | undefined // undefined = Auto, the field is not sent
  sampling: SamplingParams
  maxTokens: number | undefined
  contextWindow: number | undefined
}

/**
 * The agent turn budget for a model config (plan section 1.2): the explicit
 * agentTurnTokens when set, otherwise the defaults (2048 when reasoning is
 * off, 8192 for Auto and every level; row 13 decision 5).
 */
export function agentTurnTokens(cfg: ModelConfig | undefined, reasoning: ReasoningLevel | undefined): number {
  return cfg?.agentTurnTokens ?? (reasoning === 'off' ? 2048 : 8192)
}

/**
 * Resolve what a request carries (plan section 1.1): the session choice wins
 * over the model default, which wins over Auto; a null or invalid session
 * choice means Auto, so the model default applies. Chat uses maxOutputTokens,
 * agent turns use agentTurnTokens(cfg, resolved reasoning). contextWindow is
 * the configured override, else the probed window.
 */
export function resolveParams(
  cfg: ModelConfig | undefined,
  sessionReasoning: ReasoningLevel | null | undefined,
  probedContextLength: number | undefined,
  kind: 'chat' | 'agent',
): ResolvedParams {
  const session = isReasoningLevel(sessionReasoning) ? sessionReasoning : undefined
  const reasoning = session ?? (cfg && isReasoningLevel(cfg.reasoning) ? cfg.reasoning : undefined)
  const sampling = cfg?.sampling ? sanitizeSampling(cfg.sampling) : {}
  const maxTokens = kind === 'chat' ? cfg?.maxOutputTokens : agentTurnTokens(cfg, reasoning)
  const contextWindow = cfg?.contextWindow ?? probedContextLength
  return { reasoning, sampling, maxTokens, contextWindow }
}
/* ---------------- row 56 part 8: the Ollama context window ----------------
   Owner decision 2026-12-16: with no per-model 'context window' override,
   purr sends options.num_ctx = min(the window /api/show reports, 32768) on
   every Ollama chat and agent request, and the agent loop budgets with that
   same number, so the budget never exceeds what Ollama actually loads. A
   manual per-model value always wins (sent as num_ctx and used as the
   budget), capped at the model's own maximum when /api/show reported one.
   OpenAI-compatible servers are unchanged: they report what they load. */

/** The auto cap of the Ollama window (owner decision, row 56 part 8). */
export const OLLAMA_AUTO_CONTEXT_CAP = 32768

/** The window purr asks Ollama for when /api/show reported nothing (the same
    8192 the loop's budget falls back to, so both stay equal). */
export const OLLAMA_UNKNOWN_CONTEXT = 8192

/** The effective Ollama window: what is sent as num_ctx and used as the
    budget. source 'set' = the per-model override (capped at the model's own
    maximum when known), 'auto' = min(maximum, 32768), or 8192 when the
    maximum is unknown. */
export function ollamaContextWindow(
  override: number | undefined,
  modelMax: number | undefined,
): { numCtx: number; source: 'auto' | 'set' } {
  const max = typeof modelMax === 'number' && Number.isFinite(modelMax) && modelMax > 0 ? Math.floor(modelMax) : undefined
  if (isValidContextWindow(override)) {
    return { numCtx: max !== undefined ? Math.min(override, max) : override, source: 'set' }
  }
  return { numCtx: max !== undefined ? Math.min(max, OLLAMA_AUTO_CONTEXT_CAP) : OLLAMA_UNKNOWN_CONTEXT, source: 'auto' }
}

/** The window the agent loop budgets with (row 56 part 8): the override
    capped at the model's maximum when the provider reported one
    (ModelMeta.contextMax, Ollama only), else the probed window. For every
    other server this is exactly 'override ?? probed', as before. */
export function budgetContextWindow(
  override: number | undefined,
  probed: number | undefined,
  modelMax: number | undefined,
): number | undefined {
  if (override !== undefined) {
    return typeof modelMax === 'number' && Number.isFinite(modelMax) && modelMax > 0 ? Math.min(override, modelMax) : override
  }
  return probed
}

/** What the Connections model row shows (row 56 part 8): the effective
    window and where it comes from - 'set' when the per-model override
    applies, 'auto' otherwise. An Ollama model always has one (its num_ctx is
    always sent); another server's model has one only when the server
    reported a window or an override is set. */
export function effectiveModelContext(
  isOllama: boolean,
  override: number | undefined,
  contextLength: number | undefined,
  contextMax: number | undefined,
): { tokens: number; source: 'auto' | 'set' } | undefined {
  if (isOllama) {
    const r = ollamaContextWindow(override, contextMax)
    return { tokens: r.numCtx, source: r.source }
  }
  if (isValidContextWindow(override)) return { tokens: override, source: 'set' }
  return contextLength !== undefined ? { tokens: contextLength, source: 'auto' } : undefined
}
