/**
 * Row 51: the cloud provider presets. A preset connection is a one-click
 * cloud provider: the beginner never looks up a URL or an auth format.
 *
 * The table below is copied from the API facts checked 2026-12-15 (row 51,
 * "sources in Plan"), never from memory: the documented API root stored as
 * the connection's baseUrl, the paths the adapter appends to it, and the
 * provider name the plain-words error mapper uses.
 *
 * Pure module: no runtime imports, safe for main, preload and renderer.
 */

export type ProviderPreset = 'openai' | 'anthropic' | 'deepseek' | 'openrouter'

export interface ProviderPresetSpec {
  id: ProviderPreset
  /** the wizard tile label */
  label: string
  /** the API shape the connection speaks (the adapter dispatches on preset
      first, but the kind still describes the wire shape) */
  kind: 'openai' | 'anthropic'
  /** the documented API root, stored as the connection's baseUrl */
  root: string
  /** the path appended to the root for a chat call */
  chatPath: string
  /** the path appended to the root for the model list */
  modelsPath: string
  /** the path the wizard's Test uses instead of the model list
      (OpenRouter: GET /key, since /models needs no key) */
  testPath?: string
  /** the provider display name in the part-6 error sentences */
  providerName: string
}

/** The four presets, in the wizard's Cloud tile order. */
export const PROVIDER_PRESET_IDS: readonly ProviderPreset[] = ['openai', 'anthropic', 'deepseek', 'openrouter']

export const PROVIDER_PRESETS: Record<ProviderPreset, ProviderPresetSpec> = {
  openai: {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai',
    root: 'https://api.openai.com/v1',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    providerName: 'OpenAI',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Claude',
    kind: 'anthropic',
    root: 'https://api.anthropic.com',
    chatPath: '/v1/messages',
    modelsPath: '/v1/models',
    providerName: 'Claude',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'openai',
    root: 'https://api.deepseek.com',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    providerName: 'DeepSeek',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai',
    root: 'https://openrouter.ai/api/v1',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    // /models is public, so the Test button proves the key on /key instead
    testPath: '/key',
    providerName: 'OpenRouter',
  },
}

export function isProviderPreset(value: unknown): value is ProviderPreset {
  return typeof value === 'string' && (PROVIDER_PRESET_IDS as readonly string[]).includes(value)
}

export function presetSpec(preset: ProviderPreset): ProviderPresetSpec {
  return PROVIDER_PRESETS[preset]
}

/* ---------------- row 51 part 10: the test-only root redirect ----------------
   PURR_TEST_PRESET_URLS maps a preset to the loopback URL of the fake that
   serves its shape (`openai=http://127.0.0.1:41001,anthropic=...`, a JSON
   object is accepted too). Like PURR_TEST_PROBE_PORTS (row 39) and
   PURR_TEST_NO_AUTO_PROBE (row 21) it is honoured ONLY with
   PURR_TEST_HIDDEN=1: production always resolves the documented root, so
   nothing ever leaves the machine except to a URL the user's own connection
   names. The env is a parameter: this shared module never touches node's
   globals (the testProbePorts.ts rule). */

export function parsePresetUrlMap(raw: unknown): Map<string, string> {
  const map = new Map<string, string>()
  const text = String(raw ?? '').trim()
  if (!text) return map
  const addEntry = (key: unknown, value: unknown) => {
    const k = String(key ?? '').trim()
    const v = String(value ?? '').trim()
    if (!isProviderPreset(k)) return
    if (!/^https?:\/\/\S+$/i.test(v)) return
    map.set(k, v)
  }
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) addEntry(k, v)
      }
    } catch {
      /* an unparseable value is ignored, like every other invalid value */
    }
    return map
  }
  for (const part of text.split(',')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    addEntry(part.slice(0, eq), part.slice(eq + 1))
  }
  return map
}

/**
 * The base URL a preset connection's requests go to: the stored baseUrl
 * (the documented root the wizard saves) normally, or the test-only
 * loopback redirect of PURR_TEST_PRESET_URLS when it is set and valid for
 * that preset with PURR_TEST_HIDDEN=1.
 */
export function presetBaseUrl(
  preset: ProviderPreset,
  baseUrl: string,
  env: Record<string, string | undefined> = {},
): string {
  if (env['PURR_TEST_HIDDEN'] !== '1') return baseUrl
  const map = parsePresetUrlMap(env['PURR_TEST_PRESET_URLS'])
  const override = map.get(preset)
  return override ?? baseUrl
}

/* ---------------- the pre-listed model tables (row 51 parts 2 and 4) ----------------
   OpenAI's GET /models carries no context window, so the models purr knows
   from their model pages are pre-listed with the window the row recorded;
   DeepSeek retired 'deepseek-chat'/'reasoner' on 2026-07-24, so its two
   current models are pre-listed too (the /models entries supply their
   context_window when the server reports one). */

export interface PreListedModel {
  id: string
  /** the context window in tokens; undefined = the page was never fetched
      (gpt-6-astra, gpt-6.1-sol), so purr shows no window for them */
  contextLength?: number
}

export const OPENAI_PRELISTED_MODELS: readonly PreListedModel[] = [
  { id: 'gpt-6.1-terra', contextLength: 1050000 },
  { id: 'gpt-6-luna', contextLength: 1050000 },
  { id: 'gpt-5.6-luna', contextLength: 1050000 },
  { id: 'gpt-6-astra' },
  { id: 'gpt-6.1-sol' },
  // row 75: the two GPT-6.2 picks below; window from their model pages
  // (developers.openai.com/api/docs/models/gpt-6.2-sol.md and
  // gpt-6.2-astra.md, fetched 2026-12-16: "1,050,000 context window")
  { id: 'gpt-6.2-sol', contextLength: 1050000 },
  { id: 'gpt-6.2-astra', contextLength: 1050000 },
]

export const DEEPSEEK_PRELISTED_MODELS: readonly PreListedModel[] = [
  { id: 'deepseek-flash' },
  { id: 'deepseek-v4-pro' },
]

/** The /models ids that are not chat models (row 51 part 2): embedding,
    moderation, image and audio models never reach the picker. */
export const OPENAI_SKIP_MODEL_RE = /embedding|moderation|image|audio/i

/* ---------------- the user-visible notes the row fixes (parts 2, 3) ---------------- */

/** OpenAI never streams reasoning text (row 51 part 2). */
export const OPENAI_HIDDEN_REASONING_NOTE = 'thinking hidden by the provider'
/** Version 2026-10-21 answers 400 to temperature/top_p/top_k on every
    Anthropic model, so the sampling controls say so (row 51 part 3). */
export const ANTHROPIC_SAMPLING_NOTE = 'not used by Claude'
/** Shown by the reasoning picker for a model whose thinking can not be
    turned off (row 51 part 3). */
export const ANTHROPIC_ALWAYS_THINKS_NOTE = 'this model always thinks'

/* ---------------- row 75: the recommended picks per cloud preset ----------------
   After a cloud key is added the model list can hold dozens of ids; the
   picker and the wizard show these 1-3 picks first as cards. Every id and
   every claim below comes from the provider's own documentation, never from
   memory; the source is named next to each pick. A pick is shown ONLY when
   the live model list of the connection's key contains its id (livePicks):
   purr never offers a model the account cannot use. */

export type ModelPickBadge = 'Recommended' | 'Fast & cheap' | 'Best for code' | 'Reasoning'

export interface ModelPick {
  id: string
  badge: ModelPickBadge
  /** one plain line for a beginner, taken from the provider's own words */
  oneLine: string
  /** the context window in tokens, from the source; absent = take the live
      list's value (OpenRouter reports it) */
  contextLength?: number
  /** USD per 1M tokens, from the source; absent = take the live list's
      value (OpenRouter reports it) or show none */
  pricing?: { prompt: number; completion: number; note?: string }
}

export const PRESET_MODEL_PICKS: Record<ProviderPreset, readonly ModelPick[]> = {
  openai: [
    // developers.openai.com/api/docs/models.md (api-docs openai/source/
    // docs-models.md, 2026-12-04): "GPT-6.2 Sol: Our go-to model for everyday
    // work, from coding to powering agents at scale"; "Choose GPT-6.2 Sol to
    // balance intelligence and cost". Page gpt-6.2-sol.md (fetched
    // 2026-12-16): 1,050,000 context; Input $2, Output $10 per 1M; Chat
    // Completions supported.
    {
      id: 'gpt-6.2-sol',
      badge: 'Recommended',
      oneLine: 'Go-to model for everyday work, from coding to agents.',
      contextLength: 1050000,
      pricing: { prompt: 2, completion: 10 },
    },
    // docs-models.md: "GPT-6.2 Astra, our flagship model for complex
    // reasoning and coding". Page gpt-6.2-astra.md (fetched 2026-12-16):
    // "A reasoning model for coding, computer use, and document editing";
    // 1,050,000 context; Input $8, Output $40 per 1M; Chat Completions
    // supported.
    {
      id: 'gpt-6.2-astra',
      badge: 'Reasoning',
      oneLine: 'Flagship model for complex reasoning and coding.',
      contextLength: 1050000,
      pricing: { prompt: 8, completion: 40 },
    },
    // api-docs openai/source/docs-model-gpt-6-luna.md (2026-12-04): "Our most
    // efficient model for focused, high-volume tasks"; 1,050,000 context;
    // Input $0.1, Output $0.5 per 1M; Chat Completions supported.
    {
      id: 'gpt-6-luna',
      badge: 'Fast & cheap',
      oneLine: 'Most efficient model for focused, high-volume tasks.',
      contextLength: 1050000,
      pricing: { prompt: 0.1, completion: 0.5 },
    },
  ],
  anthropic: [
    // claude-api skill, "Current Models (cached: 2026-11-03)": Claude Opus
    // 5.5, `claude-opus-5-5`, 1M context, $4 / $20 per 1M; "the current Opus
    // and the default model".
    {
      id: 'claude-opus-5-5',
      badge: 'Recommended',
      oneLine: "The current Opus and Anthropic's default model.",
      contextLength: 1000000,
      pricing: { prompt: 4, completion: 20 },
    },
    // same table: Claude Sonnet 5.5, `claude-sonnet-5-5`, 1M, $2 / $10;
    // "speed and capability for everyday coding, agent, and enterprise work".
    {
      id: 'claude-sonnet-5-5',
      badge: 'Best for code',
      oneLine: 'Speed and capability for everyday coding and agent work.',
      contextLength: 1000000,
      pricing: { prompt: 2, completion: 10 },
    },
    // same table: Claude Haiku 5.5, `claude-haiku-5-5`, 1M, $0.10 / $0.50;
    // "Prices above are for prompts up to 100K tokens ($0.50 / $2.50 beyond)".
    {
      id: 'claude-haiku-5-5',
      badge: 'Fast & cheap',
      oneLine: 'The current Haiku, the lowest price among the Claude picks.',
      contextLength: 1000000,
      pricing: { prompt: 0.1, completion: 0.5, note: 'prompts up to 100K' },
    },
  ],
  deepseek: [
    // api-docs deepseek/source/pricing.md (2026-11-06): "Use `deepseek-flash`
    // as the model name" (DeepSeek-V4.1-Flash-1017); context 1M; Vision yes;
    // peak cache-miss input $0.3, output $1.2 per 1M ("Off-peak rates are
    // half of the peak rates").
    {
      id: 'deepseek-flash',
      badge: 'Recommended',
      oneLine: "DeepSeek's current Flash model; reads text and images.",
      contextLength: 1000000,
      pricing: { prompt: 0.3, completion: 1.2, note: 'peak; off-peak half' },
    },
    // pricing.md: `deepseek-v4-pro` (DeepSeek-V4-Pro-0813), context 1M,
    // Vision "Not supported"; peak cache-miss input $1.32, output $3.96 per
    // 1M. updates.md (2026-08-13): "greatly enhances agent capabilities"
    // (Terminal Bench 2.1, DeepSWE, NL2Repo scores listed).
    {
      id: 'deepseek-v4-pro',
      badge: 'Best for code',
      oneLine: 'Pro model with enhanced agent capabilities; text only.',
      contextLength: 1000000,
      pricing: { prompt: 1.32, completion: 3.96, note: 'peak; off-peak half' },
    },
  ],
  openrouter: [
    // OpenRouter ids from its public model list (openrouter.ai/api/v1/models,
    // fetched once 2026-12-16); the claims are the upstream provider's (the
    // sources of the Anthropic and OpenAI picks above). Context and price
    // come from the live list, which OpenRouter reports per model.
    { id: 'anthropic/claude-opus-5.5', badge: 'Recommended', oneLine: "Claude Opus 5.5, Anthropic's default model." },
    { id: 'anthropic/claude-sonnet-5.5', badge: 'Best for code', oneLine: 'Claude Sonnet 5.5, for everyday coding and agent work.' },
    { id: 'openai/gpt-6-luna', badge: 'Fast & cheap', oneLine: "GPT-6 Luna, OpenAI's most efficient model." },
  ],
}

/** The picks of a preset that the live model list contains, in table order.
    `liveIds` must be the ids the provider itself listed for this key (never
    the pre-listed table: a pre-listed id is no proof of access). */
export function livePicks(preset: ProviderPreset | undefined, liveIds: Iterable<string>): ModelPick[] {
  if (!isProviderPreset(preset)) return []
  const live = new Set(liveIds)
  return PRESET_MODEL_PICKS[preset].filter((p) => live.has(p.id))
}

/** Row 75 part 3: the model a NEW cloud connection selects by itself: the
    'Recommended' pick when the live list has it, else null (the existing
    first-model rule stands). */
export function recommendedPickId(preset: ProviderPreset | undefined, liveIds: Iterable<string>): string | null {
  return livePicks(preset, liveIds).find((p) => p.badge === 'Recommended')?.id ?? null
}

/** Row 75 parts 2-3: the model a connection selects after the wizard saved
    it: the one the user picked there when the connection's list carries it;
    else, for a NEW connection (`auto`), the 'Recommended' pick its live list
    carries; else null (the selection stays as it is). Pre-listed entries are
    no proof of access, so they never count as live. */
export function chooseConnectionModel(opts: {
  preset: ProviderPreset | undefined
  models: readonly { name: string; preListed?: boolean }[]
  explicit: string | null
  auto: boolean
}): string | null {
  if (opts.explicit !== null && opts.models.some((m) => m.name === opts.explicit)) return opts.explicit
  if (!opts.auto) return null
  return recommendedPickId(opts.preset, opts.models.filter((m) => m.preListed !== true).map((m) => m.name))
}

/** Row 75 part 2: 'All models' gets a search box above this many entries. */
export const MODEL_SEARCH_MIN = 12

/** The 'All models' search: case-insensitive substring of the id or the
    display name; an empty query keeps every entry. */
export function searchModels<T extends { name: string; displayName?: string }>(models: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...models]
  return models.filter((m) => m.name.toLowerCase().includes(q) || (m.displayName ?? '').toLowerCase().includes(q))
}

function compactTokens(tokens: number): string {
  if (tokens >= 1000000) {
    // two decimals at most, trailing zeros dropped: 1050000 -> '1.05M'
    return `${String(Math.round((tokens / 1000000) * 100) / 100)}M`
  }
  return `${Math.round(tokens / 1000)}k`
}

function usd(n: number): string {
  return `$${String(Math.round(n * 1000) / 1000)}`
}

/** The detail line of a pick card: the context window and the price where
    known ('1M context · $2 / $10 per 1M tokens'); the live list's values
    fill what the pick leaves out. Empty when neither is known. */
export function pickDetail(
  pick: ModelPick,
  live?: { contextLength?: number; pricing?: { prompt: number; completion: number } },
): string {
  const parts: string[] = []
  const ctx = pick.contextLength ?? live?.contextLength
  if (ctx !== undefined && ctx > 0) parts.push(`${compactTokens(ctx)} context`)
  const price = pick.pricing ?? live?.pricing
  if (price) {
    const note = pick.pricing?.note ? ` (${pick.pricing.note})` : ''
    parts.push(`${usd(price.prompt)} / ${usd(price.completion)} per 1M tokens${note}`)
  }
  return parts.join(' · ')
}