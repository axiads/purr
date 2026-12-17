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
import { STREAM_IDLE_BETWEEN_CHUNKS_MS, firstByteTimeoutFor, idleTimeoutFor, streamTimeoutMessage, type StreamTimeoutKind } from '../../../../shared/runWait'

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
 * Audit 55 F8, row 80: the deadlines of every model stream. A server that
 * accepts the request and then sends nothing (a wedged inference server, a
 * black-holed proxy) used to leave a request waiting for minutes with
 * nothing on screen. Row 80 splits the silence in two (shared/runWait.ts has
 * the numbers and why): before the first chunk the first-token deadline
 * (10 min for an engine on this machine, which may load the model or read a
 * long prompt slowly; 60 s for a remote one), after it the idle deadline
 * between chunks (60 s). Every chunk restarts the clock, a prompt-progress
 * chunk included, so a slow engine that works is never cut. The same rule
 * for every engine and provider: loopback or not, never a per-engine case.
 */
export const STREAM_IDLE_TIMEOUT_MS = STREAM_IDLE_BETWEEN_CHUNKS_MS

export interface StreamForOpts {
  /** overrides the idle deadline between chunks (tests) */
  idleTimeoutMs?: number
  /** overrides the first-token deadline (tests) */
  firstByteTimeoutMs?: number
}

/** Row 80: test-only deadlines, honoured only with PURR_TEST_HIDDEN=1 (the
    hidden runtime suite cannot wait minutes): PURR_TEST_STREAM_TIMEOUTS =
    "<firstByteMs>,<idleMs>". Production never reads it. */
function testDeadlines(): { first?: number; idle?: number } {
  if (process.env['PURR_TEST_HIDDEN'] !== '1') return {}
  const raw = String(process.env['PURR_TEST_STREAM_TIMEOUTS'] ?? '').split(',')
  const n = (v: string | undefined): number | undefined => {
    const x = Number(v)
    return Number.isFinite(x) && x > 0 ? x : undefined
  }
  return { first: n(raw[0]), idle: n(raw[1]) }
}

/** Streams one chat request through the adapter matching the provider;
    provider.apiKey is passed to every adapter (optional there: local
    servers ignore the header, keyed servers and presets require it).
    A timed-out stream ends with ONE terminal chunk: done, error (the plain
    words of streamTimeoutMessage) and timeout ('first-byte' | 'idle'); the
    request is aborted through the same registry as the Stop button, so the
    connection to the engine is closed, never left open. */
export async function streamFor(
  provider: ProviderInfo,
  req: ChatRequest,
  send: (chunk: ChatChunk) => void,
  opts: StreamForOpts = {},
): Promise<void> {
  const test = testDeadlines()
  const idleMs = typeof opts.idleTimeoutMs === 'number' && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : (test.idle ?? idleTimeoutFor(provider.baseUrl))
  const firstMs = typeof opts.firstByteTimeoutMs === 'number' && opts.firstByteTimeoutMs > 0
    ? opts.firstByteTimeoutMs
    : (test.first ?? firstByteTimeoutFor(provider.baseUrl))
  let timedOut: StreamTimeoutKind | null = null
  let sawChunk = false
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    if (timer) clearTimeout(timer)
    const kind: StreamTimeoutKind = sawChunk ? 'idle' : 'first-byte'
    timer = setTimeout(() => {
      // abort through the same registry as the Stop button; re-armed in case
      // the adapter had not registered its controller yet
      if (timedOut === null) timedOut = kind
      stopChat(req.requestId)
      arm()
    }, sawChunk ? idleMs : firstMs)
  }
  const guarded = (chunk: ChatChunk): void => {
    if (finished) return
    if (chunk.done) {
      finished = true
      if (timer) clearTimeout(timer)
      if (timedOut !== null && (chunk.stopped || chunk.error)) {
        // the watchdog stopped it, not the user: say so as an error
        send({ requestId: req.requestId, done: true, error: streamTimeoutMessage(timedOut, timedOut === 'idle' ? idleMs : firstMs), timeout: timedOut })
        return
      }
    } else {
      // a prompt-progress chunk proves the engine works on the prompt: it
      // restarts the first-token clock but is not the first token itself
      const progressOnly = chunk.promptProgress !== undefined && !chunk.content && !chunk.reasoning && !chunk.toolCalls
      if (!progressOnly) sawChunk = true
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
