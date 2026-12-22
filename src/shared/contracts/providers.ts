/**
 * Contractele providerilor locali (M1 din implementation design, sectiunea 2).
 * Fara importuri runtime: tipuri pure, sigure pentru main, preload si renderer.
 * Un "provider" este un server local care vorbeste Ollama (/api/*) sau
 * OpenAI-compatible (/v1/*): Ollama, llama.cpp server, LM Studio etc.
 */
import type { ChatMessage } from './types'
import type { ReasoningLevel, SamplingParams } from '../modelConfig'
import type { ProviderPreset } from '../providerPresets'

export type ProviderKind = 'ollama' | 'openai' | 'anthropic'

export interface ProviderInfo {
  /** id stabil folosit de UI si de Cereri: 'auto-ollama', 'auto-openai', 'manual:<n>' */
  id: string
  kind: ProviderKind
  baseUrl: string
  /** eticheta afisata in selectorul de modele */
  label: string
  detected: 'auto' | 'manual'
  online: boolean
  /** cheie Bearer pentru servere care cer auth (ex. Basalt qwen4); absenta pe serverele locale deschise.
      Row 57 part 5b: lives ONLY in the main process. Every payload main
      sends to the renderer carries `hasKey` instead (redactSettings /
      redactProvider in shared/settings.ts); the renderer sets it only to
      send a NEW key once, write-only, through settings:set (main merges it). */
  apiKey?: string
  /** Row 57 part 5b: the renderer's view of a stored key - true when the
      connection has one. Never persisted; main computes it. */
  hasKey?: boolean
  /** Row 57 part 5b: renderer -> main only, in settings:set: remove the
      stored key of this connection. Never persisted. */
  clearKey?: boolean
  /** Row 51 part 1: the cloud preset of the connection ('openai',
      'anthropic', 'deepseek', 'openrouter'); absent = a local server probed
      on its own shapes as today. A preset stores the documented API root as
      baseUrl and the adapter appends the documented paths. */
  preset?: ProviderPreset
}

export interface ModelMeta {
  name: string
  providerId: string
  /** dimensiunea blob-ului pe disc in bytes; 0 cand providerul nu o expune (OpenAI) */
  sizeBytes: number
  quantization?: string
  family?: string
  parameterSize?: string
  /** fereastra de context in tokeni; undefined cand nu se poate afla */
  contextLength?: number
  /** Row 48 part 2: de unde vine contextLength. 'config' = override-ul din
      ModelConfig (settings.modelConfigs); 'server' = citit de la endpoint
      (/v1/models context_length, meta.n_ctx, max_model_len, /props n_ctx,
      /api/show *.context_length); absent = serverul nu a raportat o fereastra
      (fallback-ul de 8192 traiaica in buget, dar eroarea de buget numeste
      cauza: "the server did not report a context window"). Row 51 part 7:
      'preset' = the OpenAI pre-listed table (the context windows recorded
      from the models' pages, row 51 part 2); the agent loop counts a
      'preset' window like a 'server' one, only 'config' overrides. */
  contextSource?: 'config' | 'server' | 'preset'
  /** Row 56 part 8 (Ollama only): the model's own maximum window as
      /api/show reports it. contextLength is then the effective auto window
      min(contextMax, 32768) that purr sends as num_ctx; a per-model override
      is capped at contextMax. Absent for every other provider. */
  contextMax?: number
  /** Row 75: true for an entry of the pre-listed table (OpenAI, DeepSeek)
      that the provider's own /models did NOT list for this key; such an id
      is no proof of access, so it never becomes a recommended pick card */
  preListed?: boolean
  /** Row 51 part 5: the display name the server lists next to the id
      (OpenRouter `name`); absent when the server lists no name */
  displayName?: string
  /** Row 51 part 5: the answer ceiling the server reports (OpenRouter
      top_provider.max_completion_tokens); absent = not reported */
  maxOutputTokens?: number
  /** Row 51 part 5: the price in USD per 1M tokens (OpenRouter `pricing`);
      absent when the server does not report prices */
  pricing?: { prompt: number; completion: number }
  /** true doar cand capacitatea VLM este cunoscuta; altfel preview-only (M2) */
  vision?: boolean
  /** size_vram din /api/ps (Ollama), 0 cand nu este incarcat */
  loadedVramBytes?: number
  /** metadata de thinking din /api/show (Ollama, row 13); undefined cand modelul
   *  nu expune metadata (fara support de thinking cunoscut) */
  thinking?: { values: (string | boolean)[]; default?: string }
}

export interface ChatStats {
  /** tokeni generate; din eval_count (Ollama) sau usage.completion_tokens (OpenAI) */
  evalCount: number
  /** durata generarii in ns cand providerul o da (Ollama eval_duration), altfel 0 */
  evalDurationNs: number
  /** timpi pana la primul token, in ms */
  ttftMs: number
  /** timpi totali, in ms */
  totalMs: number
  /** timpul petrecut generand tokenii, in ms: eval_duration-ul serverului cand
      exista (Ollama), altfel totalMs - ttftMs. tokPerSec se imparte la acest
      timp, nu la totalMs: citirea promptului nu e viteza de decode. */
  decodeMs?: number
  /** tok/s: din estadistica providerului cand exista, altfel estimare wallclock */
  tokPerSec: number
  /** row 23 (extensions design §2.1): tokenii de prompt reali, doar cand
      serverul ii raporteaza - usage.prompt_tokens (OpenAI) sau
      prompt_eval_count (Ollama, randul final done); niciodata estimati,
      deci lipsa = serverul nu i-a trimis (stream_options ramane netrimis,
      row 13 (d)) */
  promptTokens?: number
  /** Row 51 part 7: the reasoning tokens the server reported
      (usage.completion_tokens_details.reasoning_tokens); absent = none
      reported, never estimated */
  reasoningTokens?: number
  /** Local reliability counters of the run (repair retries, cuts,
      verification nudges, compactions, guard refusals). Never sent anywhere:
      the terminal done event carries them for display and tuning only. */
  runEvents?: RunEvents
}

/** Reliability-event counts of one agent run, recorded by the loop. */
export interface RunEvents {
  repairRetries: number
  cutRetries: number
  cuts: number
  verificationNudges: number
  /** messages stubbed by context compaction, summed over the run */
  compactions: number
  guardRefusals: number
}

export interface ChatRequest {
  requestId: string
  providerId: string
  model: string
  messages: ChatMessage[]
  /** base64 fara prefix data: (formatul Ollama); adapterul OpenAI il inconjoara singur */
  images?: string[]
  /** plafon pentru un rand de asistent (igiena buclei de tool-calling) */
  maxTokens?: number
  /** camp vechi, pastrat pentru compatibilitate: e mapat in sampling.temperature
   *  (row 13); cand ambele sunt setate, sampling.temperature castiga */
  temperature?: number
  /** nivelul de reasoning cerut de sesiune (row 13); undefined = Auto: campul
   *  nu se trimite deloc. Renderer-ul nu are incredere: builder-ul de body
   *  valideaza valoarea (clarificare (c)) */
  reasoning?: ReasoningLevel
  /** controlul de sampling al sesiunii (row 13); fiecare camp e optional,
   *  nedefinit = "nu se trimite, se aplica default-ul serverului" */
  sampling?: SamplingParams
  /** fereastra de context ceruta (Ollama num_ctx, row 13); validata ca in
   *  normalizeModelConfig (512..1048576) */
  contextWindow?: number
  /** row 29 (plan 2.6 item 2): the chat path's own session-summary field;
   *  main validates it like AgentStartRequest.summary and merges it into
   *  the messages before the provider sees them (applyChatSummary). */
  summary?: string
  /** Row 80: ask a loopback OpenAI-compatible engine for its prompt
      progress (llama.cpp `return_progress`); dropped by the 400 fallback */
  promptProgress?: boolean
}

export interface ChatChunk {
  requestId: string
  /** token/hash de text primit; absent cand done = true */
  content?: string
  /** text de reasoning primit separat (row 13): delta.reasoning_content/reasoning
   *  (OpenAI) sau message.thinking (Ollama); niciodata amestecat in content */
  reasoning?: string
  /** de ce s-a oprit generarea, cand serverul o Rapoarta (row 13): din
   *  finish_reason (OpenAI) sau done_reason (Ollama) */
  finishReason?: 'stop' | 'length' | 'other'
  /** tokeni de reasoning din usage.completion_tokens_details.reasoning_tokens
   *  (row 13); doar cand serverul ii raporteaza, niciodata estimati */
  reasoningTokens?: number
  /** Row 52: the native tool calls the server streamed in
      choices[].delta.tool_calls (OpenAI-compatible adapters), assembled from
      their fragments per index, sent once at the end of the stream. Only the
      agent turn accumulator (agent/turn.ts) turns the first one into purr's
      JSON call; the plain chat path ignores the field and keeps the text. */
  toolCalls?: NativeToolCall[]
  /** Row 80: the engine's prompt-processing progress, only when it reports
      it (llama.cpp `return_progress`: prompt_progress { total, cache,
      processed }); a liveness signal and the run card's percent */
  promptProgress?: { total: number; cache: number; processed: number }
  done: boolean
  stopped?: boolean
  error?: string
  /** Row 80: set on the terminal chunk when purr's own deadline ended the
      stream ('first-byte': no chunk at all; 'idle': silence mid-stream) */
  timeout?: 'first-byte' | 'idle'
  stats?: ChatStats
}

/** Row 52: one native tool call, assembled from its streamed fragments;
    `arguments` is the JSON text exactly as the fragments joined it. */
export interface NativeToolCall {
  id?: string
  name: string
  arguments: string
}

/** Rezultatul sondei engine: provideri detectati + modele reale + VRAM total. */
export interface EngineProbeResult {
  providers: ProviderInfo[]
  models: ModelMeta[]
  online: boolean
  /** VRAM total detecting din nvidia-smi (GB); undefined cand nu se poate detecta */
  vramTotalGb?: number
}

/** Row 46 part 1: the live status of ONE endpoint, as the Connections cards
    show it ("Online - N models" / "Offline - <reason>"). The reason is one of
    the short strings of providers/types.ts ProbeFailReason; null when online. */
export interface EndpointStatus {
  online: boolean
  /** how many models the endpoint lists when online (0 otherwise) */
  modelCount: number
  reason: string | null
}

/** id -> status, one entry per manual endpoint of the settings */
export type EndpointStatusMap = Record<string, EndpointStatus>

/** Row 49 part 5: the result of the wizard's Test button for a typed
    address. Main probes both shapes (Ollama then OpenAI-compatible), so the
    result also says which shape answered; reason is one of the short strings
    of providers/types.ts ProbeFailReason when offline, null when online. */
export interface EndpointTestResult {
  online: boolean
  reason: string | null
  /** the shape that answered; null when nothing answered */
  kind: ProviderKind | null
  /** the models the address lists (name; contextLength when the server
      reports it - undefined otherwise, row 49: shown only when defined) */
  models: { name: string; contextLength?: number; preListed?: boolean; displayName?: string; pricing?: { prompt: number; completion: number } }[]
}

/** Row 49 part 7: the server-reported fields the telemetry panel shows under
    "Server" for a remote connection (Ollama /api/ps, llama.cpp /props,
    Basalt/Strata /health). Plain labels only; empty fields = the server
    reports nothing known. */
export interface ServerInfoResult {
  address: string
  fields: { label: string; value: string }[]
}