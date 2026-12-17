/**
 * Row 51 part 3: the Anthropic native adapter (global fetch, no SDK - the
 * standing zero-dependency rule; the @anthropic-ai/sdk logic that other
 * connectors use is only adapted here, never imported).
 *
 * Contract (copied from the API facts checked 2026-12-15, row 51 part 3):
 * - headers: `x-api-key: <key>`, `anthropic-version: 2026-10-21`,
 *   `content-type: application/json`;
 * - POST {root}/v1/messages with {model, max_tokens (required), system,
 *   messages, stream: true}; images are {type:'image', source:{type:'base64',
 *   media_type, data}} content parts;
 * - messages are user/assistant only, the first must be user, same-role
 *   turns are merged; the system messages are joined into `system`;
 * - thinking comes from GET /v1/models `capabilities.thinking.types` (see
 *   anthropicThinkingFields); sampling is NEVER sent: version 2026-10-21
 *   answers 400 to temperature/top_p/top_k on every model;
 * - SSE: message_start (the three usage input fields sum to the prompt
 *   tokens), content_block_delta (text_delta -> content, thinking_delta ->
 *   reasoning, signature_delta ignored), message_delta (stop_reason mapping,
 *   usage.output_tokens is cumulative - keep the last), message_stop, ping
 *   ignored, `event: error` {error:{type,message}} ends the stream with the
 *   row-51 part-6 words.
 */
import type { ChatChunk, ChatRequest, ChatStats, ModelMeta } from '../../../../shared/contracts/providers'
import type { ChatMessage } from '../../../../shared/contracts/types'
import { registerChat, releaseChat } from './types'
import { isReasoningLevel, type ReasoningLevel } from '../../../../shared/modelConfig'
import { presetBaseUrl, presetSpec } from '../../../../shared/providerPresets'
import { mapProviderError } from './providerErrors'
import { imageMediaType } from './imageMediaType'

/** The fixed version header (row 51 part 3). */
export const ANTHROPIC_VERSION = '2026-10-21'
/** The ceiling of the min(model max_tokens, 64000) rule. */
const MAX_TOKENS_CEILING = 64000
/** The thinking budgets of the 'enabled' type (row 51 part 3). */
const THINKING_BUDGETS: Record<'low' | 'medium' | 'high', number> = { low: 2048, medium: 8192, high: 16384 }
const THINKING_BUDGET_MIN = 1024

export interface AnthropicModelCaps {
  /** the entry's max_tokens: the ceiling of the request's max_tokens rule */
  maxTokens?: number
  /** capabilities.image_input */
  vision?: boolean
  /** capabilities.thinking.types */
  thinkingTypes?: string[]
  /** the entry's display_name */
  displayName?: string
}

/** What the server last reported per base+model (the /v1/models list fills
    it; a chat call reads the caps of its model from here). */
const capsCache = new Map<string, AnthropicModelCaps>()

const capsKey = (baseUrl: string, model: string): string => `${baseUrl}\u0000${model}`

/* ---------------- the pure wire logic (unit-testable) ---------------- */

/** The budget_tokens of an 'enabled' thinking block: the level's budget, at
    least 1024 and below max_tokens (row 51 part 3). A max_tokens too small
    for the 1024 floor gives what is left below it. */
export function anthropicBudgetTokens(level: 'low' | 'medium' | 'high', maxTokens: number): number {
  const budget = THINKING_BUDGETS[level]
  const cap = Math.floor(maxTokens) - 1
  if (!Number.isFinite(cap) || cap < 1) return 1
  if (cap < THINKING_BUDGET_MIN) return cap
  return Math.max(THINKING_BUDGET_MIN, Math.min(budget, cap))
}

export interface AnthropicThinkingFields {
  thinking?: Record<string, unknown>
  output_config?: Record<string, unknown>
  /** true when the model can not stop thinking (the picker's note) */
  alwaysThinks?: boolean
}

/**
 * The thinking/output_config fields of a request (row 51 part 3):
 * - Auto (no level): both omitted;
 * - a level with 'adaptive' in types: {type:'adaptive',display:'summarized'}
 *   + output_config {effort: the level};
 * - a level without it: {type:'enabled', budget_tokens} (2048/8192/16384);
 * - off: {type:'disabled'} when types.disabled, else {type:'between_tools'}
 *   when supported, else for an adaptive model the lowest effort ('low')
 *   with alwaysThinks; an enabled-only model omits `thinking` (= no thinking);
 * - unknown types (the list never arrived): both omitted, like Auto.
 */
export function anthropicThinkingFields(
  level: ReasoningLevel | undefined,
  types: string[] | undefined,
  maxTokens: number,
): AnthropicThinkingFields {
  if (!isReasoningLevel(level) && level !== 'off') return {}
  if (!Array.isArray(types) || types.length === 0) return {}
  const adaptive = types.includes('adaptive')
  if (level !== 'off') {
    if (adaptive) {
      return {
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort: level },
      }
    }
    if (types.includes('enabled')) {
      return { thinking: { type: 'enabled', budget_tokens: anthropicBudgetTokens(level, maxTokens) } }
    }
    // neither shape is supported: nothing to send (the model does not think)
    return {}
  }
  // off
  if (types.includes('disabled')) return { thinking: { type: 'disabled' } }
  if (types.includes('between_tools')) return { thinking: { type: 'between_tools' } }
  // the model always thinks: the lowest effort the shape allows
  if (adaptive) {
    return {
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'low' },
      alwaysThinks: true,
    }
  }
  // an enabled-only model (no adaptive) does not think when `thinking` is
  // omitted: off sends nothing (review 1 R4 - the first version turned
  // thinking ON with a 2048 budget for 'off')
  return {}
}

/** The required max_tokens of the request: the request's own when set, else
    min(model max_tokens, 64000) (row 51 part 3). */
export function anthropicMaxTokens(req: ChatRequest, caps: AnthropicModelCaps | undefined): number {
  if (typeof req.maxTokens === 'number' && Number.isFinite(req.maxTokens) && req.maxTokens > 0) {
    return Math.floor(req.maxTokens)
  }
  const modelMax = typeof caps?.maxTokens === 'number' && caps.maxTokens > 0 ? Math.floor(caps.maxTokens) : MAX_TOKENS_CEILING
  return Math.min(modelMax, MAX_TOKENS_CEILING)
}

/** One Anthropic message of the request body. */
export interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: string | Array<Record<string, unknown>>
}

/**
 * The messages + system of the body (row 51 part 3): system messages are
 * joined (into `system`), the rest keeps user/assistant only, the first
 * message must be user (leading non-user messages are dropped), and
 * consecutive same-role turns are merged. The images (base64 without the
 * data: prefix, the ChatRequest contract) become image content parts on the
 * last user message.
 */
export function buildAnthropicMessages(
  messages: ChatMessage[],
  images?: string[],
): { system?: string; messages: AnthropicMessage[] } {
  const systemParts: string[] = []
  const turns: AnthropicMessage[] = []
  for (const m of messages ?? []) {
    if (m.role === 'system') {
      if (typeof m.content === 'string' && m.content.length > 0) systemParts.push(m.content)
      continue
    }
    if (m.role !== 'user' && m.role !== 'assistant') continue
    const last = turns[turns.length - 1]
    if (last && last.role === m.role) {
      // same-role turns merge (row 51 part 3)
      if (Array.isArray(last.content)) {
        last.content.push({ type: 'text', text: m.content })
      } else {
        last.content = `${last.content}\n\n${m.content}`
      }
      continue
    }
    turns.push({ role: m.role, content: m.content })
  }
  // the first message must be user: drop the leading non-user turns
  while (turns.length > 0 && turns[0].role !== 'user') turns.shift()
  // the images ride the last user message
  if (images && images.length > 0) {
    let lastUser = -1
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === 'user') { lastUser = i; break }
    }
    if (lastUser >= 0) {
      const m = turns[lastUser]
      const text = Array.isArray(m.content) ? '' : m.content
      const parts: Array<Record<string, unknown>> = []
      if (text) parts.push({ type: 'text', text })
      for (const b64 of images) {
        parts.push({ type: 'image', source: { type: 'base64', media_type: imageMediaType(b64), data: b64 } })
      }
      m.content = parts
    }
  }
  return {
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    messages: turns,
  }
}

/* ---------------- the model list ---------------- */

interface RawAnthropicModel {
  id?: unknown
  display_name?: unknown
  max_input_tokens?: unknown
  max_tokens?: unknown
  capabilities?: { image_input?: unknown; thinking?: { types?: unknown } }
}

/** A capability leaf of GET /v1/models: the API returns the full capability
    tree with `{supported: true|false}` at each leaf (claude-api skill,
    shared/models.md: `capabilities.image_input.supported`,
    `capabilities.thinking.types.adaptive.supported`). A bare boolean is read
    the same way. */
function leafSupported(v: unknown): boolean {
  if (v === true) return true
  return !!v && typeof v === 'object' && (v as { supported?: unknown }).supported === true
}

/** The supported thinking types of an entry: the keys of
    `capabilities.thinking.types` whose leaf says supported (the documented
    object shape); a plain array of names is accepted too. Review 1 R1: the
    first version read only an array, so against the real object shape every
    model had no types and the reasoning picker sent nothing. */
export function supportedThinkingTypes(types: unknown): string[] | undefined {
  if (Array.isArray(types)) return types.filter((t): t is string => typeof t === 'string')
  if (!types || typeof types !== 'object') return undefined
  return Object.entries(types as Record<string, unknown>)
    .filter(([, leaf]) => leafSupported(leaf))
    .map(([name]) => name)
}

/** True when the /v1/models entry is usable. */
function readCaps(m: RawAnthropicModel): AnthropicModelCaps | null {
  if (typeof m.id !== 'string' || m.id.length === 0) return null
  const types = supportedThinkingTypes(m.capabilities?.thinking?.types)
  return {
    ...(typeof m.max_tokens === 'number' && m.max_tokens > 0 ? { maxTokens: m.max_tokens } : {}),
    ...(leafSupported(m.capabilities?.image_input) ? { vision: true } : {}),
    ...(types !== undefined ? { thinkingTypes: types } : {}),
    ...(typeof m.display_name === 'string' && m.display_name.length > 0 ? { displayName: m.display_name } : {}),
  }
}

/**
 * GET {root}/v1/models?limit=1000 with the has_more/last_id paging of the
 * row, mapped to ModelMeta: max_input_tokens is the context window
 * ('server'), capabilities.image_input is vision, display_name the name.
 * The caps of every entry also feed the chat body (max_tokens ceiling,
 * thinking types).
 */
export async function listModels(baseUrl: string, providerId: string, apiKey?: string, signal?: AbortSignal): Promise<ModelMeta[]> {
  const base = presetBaseUrl('anthropic', baseUrl, process.env)
  const spec = presetSpec('anthropic')
  const headers: Record<string, string> = {
    'anthropic-version': ANTHROPIC_VERSION,
    ...(apiKey ? { 'x-api-key': apiKey } : {}),
  }
  const metas: ModelMeta[] = []
  let lastId: string | undefined
  for (let page = 0; page < 20; page++) {
    const qs = lastId ? `?limit=1000&last_id=${encodeURIComponent(lastId)}` : '?limit=1000'
    const pageSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000)
    const res = await fetch(`${base}${spec.modelsPath}${qs}`, { headers, signal: pageSignal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = (await res.json()) as { data?: RawAnthropicModel[]; has_more?: unknown; last_id?: unknown }
    for (const entry of body.data ?? []) {
      const caps = readCaps(entry)
      if (!caps) continue
      capsCache.set(capsKey(base, String(entry.id)), caps)
      const contextLength = typeof entry.max_input_tokens === 'number' && entry.max_input_tokens > 0 ? entry.max_input_tokens : undefined
      const types = caps.thinkingTypes
      metas.push({
        name: String(entry.id),
        ...(caps.displayName ? { displayName: caps.displayName } : {}),
        providerId,
        sizeBytes: 0,
        ...(contextLength !== undefined ? { contextLength, contextSource: 'server' as const } : {}),
        ...(caps.vision ? { vision: true } : {}),
        ...(Array.isArray(types) && types.length > 0 ? { thinking: { values: types } } : {}),
      })
    }
    if (body.has_more !== true || typeof body.last_id !== 'string' || body.last_id.length === 0) break
    lastId = body.last_id
  }
  return metas
}

/** The caps of a model, fetching the list once when the cache does not know
    the model yet; a failed fetch leaves the caps unknown (the thinking
    fields are then omitted, like Auto). */
/* Row 85 (F07): the caps listing runs inside the chat request's cancellable
   path (Stop and the first-token watchdog abort it), with one deadline for
   every page, and a root whose listing failed (or did not know the model)
   is not listed again for CAPS_RELIST_AFTER_MS: a black-holed /v1/models no
   longer stalls every turn. A listing cut by the caller's abort is not
   remembered. */
const CAPS_FETCH_DEADLINE_MS = 10_000
const CAPS_RELIST_AFTER_MS = 10 * 60_000
const capsListedAt = new Map<string, number>()

async function ensureCaps(base: string, model: string, apiKey?: string, signal?: AbortSignal): Promise<AnthropicModelCaps | undefined> {
  const hit = capsCache.get(capsKey(base, model))
  if (hit) return hit
  const listedAt = capsListedAt.get(base)
  if (listedAt !== undefined && Date.now() - listedAt < CAPS_RELIST_AFTER_MS) return undefined
  const deadline = AbortSignal.timeout(CAPS_FETCH_DEADLINE_MS)
  try {
    // GET /v1/models needs the key like every Anthropic call (review 1 R3)
    await listModels(base, 'anthropic-caps', apiKey, signal ? AbortSignal.any([signal, deadline]) : deadline)
  } catch {
    /* the caps stay unknown */
  }
  if (!signal?.aborted) capsListedAt.set(base, Date.now())
  return capsCache.get(capsKey(base, model))
}

/* ---------------- the chat stream ---------------- */

interface RawUsage {
  input_tokens?: unknown
  cache_creation_input_tokens?: unknown
  cache_read_input_tokens?: unknown
  output_tokens?: unknown
}

function sumPromptTokens(usage: RawUsage | undefined): number | undefined {
  if (!usage) return undefined
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens]
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
  if (parts.length === 0) return undefined
  return parts.reduce((a, b) => a + b, 0)
}

/** Streaming SSE to {root}/v1/messages; AbortController per requestId, the
    same contract as the other adapters. */
export async function streamChat(
  baseUrl: string,
  req: ChatRequest,
  send: (chunk: ChatChunk) => void,
  apiKey?: string,
): Promise<void> {
  const ctrl = new AbortController()
  registerChat(req.requestId, ctrl)

  const t0 = performance.now()
  let firstTokenMs = 0
  let receivedFirst = false
  let fullText = ''
  let completionTokens = 0
  let promptTokens: number | undefined

  const base = presetBaseUrl('anthropic', baseUrl, process.env)
  const spec = presetSpec('anthropic')
  const caps = await ensureCaps(base, req.model, apiKey, ctrl.signal)
  const maxTokens = anthropicMaxTokens(req, caps)
  const level = isReasoningLevel(req.reasoning) ? req.reasoning : undefined
  const thinking = anthropicThinkingFields(level, caps?.thinkingTypes, maxTokens)
  const { system, messages } = buildAnthropicMessages(req.messages, req.images)

  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: maxTokens,
    ...(system !== undefined ? { system } : {}),
    messages,
    stream: true,
    ...thinking.thinking !== undefined ? { thinking: thinking.thinking } : {},
    ...thinking.output_config !== undefined ? { output_config: thinking.output_config } : {},
    // sampling is never sent (row 51 part 3): version 2026-10-21 answers 400
    // to temperature/top_p/top_k on every model
  }

  const markFirst = (): void => {
    if (!receivedFirst) {
      receivedFirst = true
      firstTokenMs = performance.now() - t0
    }
  }

  // audit 55 F9: kept outside the try so the finally can cancel the body
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    if (messages.length === 0) {
      throw Object.assign(new Error('empty'), {
        providerMapped: mapProviderError({
          status: 400,
          message: 'the conversation must contain a user message',
          model: req.model,
          providerName: spec.providerName,
        }),
      })
    }
    const res = await fetch(`${base}${spec.chatPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': ANTHROPIC_VERSION,
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok || !res.body) {
      let errorType: string | undefined
      let message: string | undefined
      try {
        const errBody = (await res.json()) as { error?: { type?: unknown; message?: unknown } }
        if (typeof errBody.error?.type === 'string') errorType = errBody.error.type
        if (typeof errBody.error?.message === 'string') message = errBody.error.message
      } catch {
        /* the body was not JSON: the status alone decides */
      }
      const retryRaw = res.headers.get('retry-after')
      const retryAfterSec = retryRaw !== null && Number.isFinite(Number(retryRaw)) ? Number(retryRaw) : undefined
      throw Object.assign(new Error(`HTTP ${res.status}`), {
        providerMapped: mapProviderError({
          status: res.status,
          errorType,
          message,
          retryAfterSec,
          model: req.model,
          providerName: spec.providerName,
        }),
      })
    }

    reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    // audit 55 F2: a complete message carries a stop_reason (message_delta)
    // and ends with message_stop; a stream with neither was cut short
    let sawEnd = false

    const handleLine = (raw: string): void => {
      const line = raw.trim()
      // ping events and comments carry nothing; every decision is on the data
      if (!line.startsWith('data:')) return
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') return
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(payload) as Record<string, unknown>
      } catch {
        return
      }
      const type = typeof obj.type === 'string' ? obj.type : ''
      if (type === 'error' || line.startsWith('event: error')) {
        const err = obj.error as { type?: unknown; message?: unknown } | undefined
        throw Object.assign(new Error('stream error'), {
          providerMapped: mapProviderError({
            status: null,
            errorType: typeof err?.type === 'string' ? err.type : undefined,
            message: typeof err?.message === 'string' ? err.message : undefined,
            model: req.model,
            providerName: spec.providerName,
          }),
        })
      }
      if (type === 'message_start') {
        const msg = obj.message as { usage?: RawUsage } | undefined
        const sum = sumPromptTokens(msg?.usage)
        if (sum !== undefined) promptTokens = sum
        return
      }
      if (type === 'content_block_delta') {
        const delta = obj.delta as { type?: unknown; text?: unknown; thinking?: unknown } | undefined
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
          fullText += delta.text
          markFirst()
          send({ requestId: req.requestId, done: false, content: delta.text })
        } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
          markFirst()
          send({ requestId: req.requestId, done: false, reasoning: delta.thinking })
        }
        // signature_delta and every other delta type is ignored (row 51 part 3)
        return
      }
      if (type === 'message_delta') {
        const delta = obj.delta as { stop_reason?: unknown } | undefined
        // usage rides the EVENT data (a sibling of delta), and its
        // output_tokens is cumulative: keep the last one seen
        const usage = obj.usage as RawUsage | undefined
        if (typeof usage?.output_tokens === 'number' && usage.output_tokens >= 0) {
          completionTokens = usage.output_tokens
        }
        if (typeof delta?.stop_reason === 'string' && delta.stop_reason.length > 0) {
          sawEnd = true
          const reason =
            delta.stop_reason === 'end_turn' || delta.stop_reason === 'stop_sequence'
              ? 'stop'
              : delta.stop_reason === 'max_tokens'
                ? 'length'
                : 'other'
          send({ requestId: req.requestId, done: false, finishReason: reason })
        }
        return
      }
      if (type === 'message_stop') sawEnd = true
      // ping and anything unknown: ignored (message_stop only marks the
      // message complete; the transport still ends the stream)
    }

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        handleLine(line)
      }
    }
    buf += decoder.decode()
    if (buf.trim()) handleLine(buf)
    if (!sawEnd) {
      throw Object.assign(new Error('stream cut'), {
        providerMapped: mapProviderError({ status: null, model: req.model, providerName: spec.providerName }),
      })
    }

    const totalMs = performance.now() - t0
    const elapsedSec = Math.max(totalMs / 1000, 0.001)
    const estTokens = Math.ceil(fullText.length / 4)
    const stats: ChatStats = {
      evalCount: completionTokens || estTokens,
      evalDurationNs: 0,
      ttftMs: firstTokenMs,
      totalMs,
      tokPerSec: completionTokens > 0 ? completionTokens / elapsedSec : estTokens / elapsedSec,
      ...(promptTokens !== undefined ? { promptTokens } : {}),
    }
    send({ requestId: req.requestId, done: true, stats })
  } catch (err) {
    if (ctrl.signal.aborted) {
      send({ requestId: req.requestId, done: true, stopped: true })
    } else {
      // the mapper's sentence when the failure went through one (an HTTP
      // error, a stream error event), the raw message otherwise
      const mapped = (err as { providerMapped?: unknown }).providerMapped
      send({
        requestId: req.requestId,
        done: true,
        error: typeof mapped === 'string' ? mapped : err instanceof Error ? err.message : String(err),
      })
    }
  } finally {
    // audit 55 F9: after an error event the rest of the body is never read;
    // cancel it so the connection is released now, not at GC
    if (reader) void reader.cancel().catch(() => undefined)
    releaseChat(req.requestId)
  }
}