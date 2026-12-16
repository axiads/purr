/* ============================================================
   Row 33: the ONE door to the provider adapters' streamChat.
   Every model call in src/main goes through here, so the
   endpoint's apiKey always travels with the request (Bearer
   for the OpenAI family and Ollama, x-api-key for the
   Anthropic preset - row 51 part 3). The grep guard in
   scripts/test-provider-auth.mjs keeps new callers from
   importing the adapters' streamChat directly and skipping
   the key again.

   Row 51: a connection with a preset dispatches on the preset
   first (the anthropic native adapter, the OpenAI-family
   preset adapter); a connection without one keeps today's
   kind-based dispatch (ollama / openai-compatible).
   ============================================================ */
import type { ChatChunk, ChatRequest, ProviderInfo } from '../../../../shared/contracts/providers'
import { listModels as ollamaList, streamChat as ollamaStream } from './ollamaProvider'
import { listModels as openaiList, streamChat as openaiStream } from './openaiProvider'
import { listModels as anthropicList, streamChat as anthropicStream } from './anthropicProvider'
import { isFamilyPreset, listPresetModels, streamPresetChat } from './presetProvider'
import type { ModelProvider } from './modelProvider'
import { stopChat } from './types'

/* Refactor C2: the four adapters behind the common ModelProvider
   interface; each method forwards to the adapter's own function with
   the same arguments the dispatch below always passed. */
export const ollamaModelProvider: ModelProvider = {
  id: 'ollama',
  listModels: (p) => ollamaList(p.baseUrl, p.id, p.apiKey),
  streamChat: (p, req, send) => ollamaStream(p.baseUrl, req, send, p.apiKey),
}
export const openaiModelProvider: ModelProvider = {
  id: 'openai-compatible',
  listModels: (p) => openaiList(p.baseUrl, p.id, p.apiKey),
  streamChat: (p, req, send) => openaiStream(p.baseUrl, req, send, p.apiKey),
}
export const anthropicModelProvider: ModelProvider = {
  id: 'anthropic',
  listModels: (p) => anthropicList(p.baseUrl, p.id, p.apiKey),
  streamChat: (p, req, send) => anthropicStream(p.baseUrl, req, send, p.apiKey),
}
export const presetModelProvider: ModelProvider = {
  id: 'openai-family-preset',
  listModels: (p) => listPresetModels(p.preset!, p.baseUrl, p.id, p.apiKey),
  streamChat: (p, req, send) => streamPresetChat(p.preset!, p, req, send),
}

/** The adapter serving a connection. Row 51: a connection with a preset
    dispatches on the preset first; one without keeps the kind-based
    dispatch (ollama / openai-compatible). */
export function modelProviderFor(provider: ProviderInfo): ModelProvider {
  if (provider.preset === 'anthropic') return anthropicModelProvider
  if (provider.preset && isFamilyPreset(provider.preset)) return presetModelProvider
  if (provider.kind === 'ollama') return ollamaModelProvider
  return openaiModelProvider
}

/**
 * Audit 55 F8: the inactivity deadline of every model stream. A server that
 * accepts the request and then sends nothing (a wedged inference server, a
 * black-holed proxy) used to leave plain chat waiting forever. The clock
 * restarts on every chunk, so a long answer is never cut; it only measures
 * silence. Generous on purpose (decided by Claude, to confirm): a local
 * server may say nothing while it loads a large model from disk or
 * processes a long prompt on a slow machine. The agent loop keeps its own
 * shorter step timeout (STEP_TIMEOUT_MS), which fires first there.
 */
export const STREAM_IDLE_TIMEOUT_MS = 300_000

/** Streams one chat request through the adapter matching the provider;
    provider.apiKey is passed to every adapter (optional there: local
    servers ignore the header, keyed servers and presets require it).
    opts.idleTimeoutMs overrides the inactivity deadline (tests). */
export async function streamFor(
  provider: ProviderInfo,
  req: ChatRequest,
  send: (chunk: ChatChunk) => void,
  opts: { idleTimeoutMs?: number } = {},
): Promise<void> {
  const idleMs = typeof opts.idleTimeoutMs === 'number' && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : STREAM_IDLE_TIMEOUT_MS
  let timedOut = false
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      // abort through the same registry as the Stop button; re-armed in case
      // the adapter had not registered its controller yet
      timedOut = true
      stopChat(req.requestId)
      arm()
    }, idleMs)
  }
  const guarded = (chunk: ChatChunk): void => {
    if (finished) return
    if (chunk.done) {
      finished = true
      if (timer) clearTimeout(timer)
      if (timedOut && chunk.stopped) {
        // the watchdog stopped it, not the user: say so as an error
        send({ requestId: req.requestId, done: true, error: `The provider timed out (no data for ${Math.round(idleMs / 1000)} s)` })
        return
      }
    } else {
      arm()
    }
    send(chunk)
  }
  arm()
  try {
    // row 51: the preset decides the wire shape (the kind alone no longer does)
    await modelProviderFor(provider).streamChat(provider, req, guarded)
  } finally {
    if (timer) clearTimeout(timer)
  }
}
