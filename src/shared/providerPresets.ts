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