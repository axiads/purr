/**
 * Row 51 parts 2, 4 and 5: the OpenAI-family cloud presets (OpenAI,
 * DeepSeek, OpenRouter). One module, one per-preset wire spec: the body
 * builder, the headers and the stream mapping differ per preset, the SSE
 * plumbing is the same shape as openaiProvider (data: lines, the [DONE]
 * sentinel, comments ignored, the buffer after finish_reason still read).
 *
 * The paths come from the preset table (the documented root stored as
 * baseUrl + the documented path), NEVER through openaiProvider's /v1 append
 * (row 51 "checked before launch" (a): no /v1/v1). The plain-words errors
 * are the one mapper of providerErrors.ts (part 6). The key travels only in
 * the auth header, never in a URL or a body (part 9).
 */
import type { ChatChunk, ChatRequest, ChatStats, ProviderInfo } from '../../../../shared/contracts/providers'
import { registerChat, releaseChat } from './types'
import { OPENAI_HIDDEN_REASONING_NOTE, presetBaseUrl, presetSpec, type ProviderPreset } from '../../../../shared/providerPresets'
import { mapProviderError, type ProviderErrorInput } from './providerErrors'
import { imageMediaType } from './imageMediaType'
import { ToolCallAccumulator } from './toolCallDeltas'
import { buildDeepSeekBody, buildOpenAiPresetBody, buildOpenRouterBody, carriesOpenAiPresetExtras, openRouterReasoningDelta } from './presetBodies'
import { listPresetModels, openRouterCache, openRouterSupported } from './presetModels'
export { buildDeepSeekBody, buildOpenAiPresetBody, buildOpenRouterBody, carriesOpenAiPresetExtras, isFamilyPreset, openRouterReasoningDelta } from './presetBodies'
export { listPresetModels } from './presetModels'

// row 52: native tool calls streamed in delta.tool_calls

/* ---------------- the chat stream ---------------- */

/** Providers that answered 400 to the OpenAI preset's extras: for them the
    request goes out without the conditional fields for the rest of the app
    session (row 13 (f), the same rule as openaiProvider). */
const noExtras = new Set<string>()

interface RawUsage {
  prompt_tokens?: unknown
  completion_tokens?: unknown
  completion_tokens_details?: { reasoning_tokens?: unknown }
}

function authHeaders(preset: ProviderPreset, apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
  if (preset === 'openrouter') headers['X-OpenRouter-Title'] = 'purr'
  return headers
}

function retryAfterSec(res: Response): number | undefined {
  const raw = res.headers.get('retry-after')
  if (raw === null) return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

/** Streaming SSE to the preset's chat path; the per-preset delta mapping and
    the part-6 error words. AbortController per requestId, like the others. */
export async function streamPresetChat(
  preset: ProviderPreset,
  provider: ProviderInfo,
  req: ChatRequest,
  send: (chunk: ChatChunk) => void,
): Promise<void> {
  const ctrl = new AbortController()
  registerChat(req.requestId, ctrl)
  const spec = presetSpec(preset)
  const base = presetBaseUrl(preset, provider.baseUrl, process.env)
  const apiKey = provider.apiKey

  const t0 = performance.now()
  let firstTokenMs = 0
  let receivedFirst = false
  let fullText = ''
  let completionTokens = 0
  let promptTokens: number | undefined
  let reasoningTokens: number | undefined
  let hiddenNoteSent = false

  // OpenAI-family images: content parts with image_url (data URL), the
  // openaiProvider shape
  const messages: unknown[] = req.messages.map((m, i) => {
    const isLastUser = i === req.messages.length - 1 && m.role === 'user'
    if (isLastUser && req.images?.length) {
      return {
        role: m.role,
        content: [
          { type: 'text', text: m.content },
          ...req.images.map((b64) => ({ type: 'image_url', image_url: { url: `data:${imageMediaType(b64)};base64,${b64}` } })),
        ],
      }
    }
    return { role: m.role, content: m.content }
  })

  const post = (body: Record<string, unknown>): Promise<Response> =>
    fetch(`${base}${spec.chatPath}`, {
      method: 'POST',
      headers: authHeaders(preset, apiKey),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })

  const mappedError = (input: Omit<ProviderErrorInput, 'model' | 'providerName'>): Error =>
    Object.assign(new Error('provider error'), { providerMapped: mapProviderError({ ...input, model: req.model, providerName: spec.providerName }) })

  const markFirst = (): void => {
    if (!receivedFirst) {
      receivedFirst = true
      firstTokenMs = performance.now() - t0
    }
  }

  // audit 55 F9: kept outside the try so the finally can cancel the body
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    let body: Record<string, unknown>
    if (preset === 'openai') {
      const extrasWanted = !noExtras.has(req.providerId)
      body = buildOpenAiPresetBody(req, messages, { extras: extrasWanted })
    } else if (preset === 'deepseek') {
      body = buildDeepSeekBody(req, messages)
    } else {
      // openrouter: the body gates on the model's supported_parameters; the
      // session cache holds them after the first list (public endpoint)
      if (openRouterCache.get(base) === undefined) {
        await listPresetModels(preset, provider.baseUrl, req.providerId, apiKey).catch(() => undefined)
      }
      body = buildOpenRouterBody(req, messages, openRouterSupported(preset, provider.baseUrl, req.model))
    }

    let res = await post(body)
    // row 13 (f) for the OpenAI preset: a 400 before the stream on a request
    // that carried an extra -> one single retry without the extras
    if (preset === 'openai' && res.status === 400 && !noExtras.has(req.providerId) && carriesOpenAiPresetExtras(body)) {
      noExtras.add(req.providerId)
      await res.body?.cancel().catch(() => undefined)
      res = await post(buildOpenAiPresetBody(req, messages, { extras: false }))
    }
    if (!res.ok || !res.body) {
      let errorType: string | undefined
      let errorCode: string | number | undefined
      let message: string | undefined
      try {
        const errBody = (await res.json()) as {
          error?: { type?: unknown; code?: unknown; message?: unknown }
        }
        if (typeof errBody.error?.type === 'string') errorType = errBody.error.type
        if (typeof errBody.error?.code === 'string' || typeof errBody.error?.code === 'number') errorCode = errBody.error.code
        if (typeof errBody.error?.message === 'string') message = errBody.error.message
      } catch {
        /* the body was not JSON: the status alone decides */
      }
      throw mappedError({
        status: res.status,
        errorType,
        errorCode,
        message,
        retryAfterSec: retryAfterSec(res),
      })
    }

    reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let sawDone = false
    let finishReasonSent = false
    // row 52: native tool calls streamed in delta.tool_calls
    const nativeCalls = new ToolCallAccumulator()

    const handleLine = (raw: string): boolean => {
      const line = raw.trim()
      // comment lines (": keep-alive", row 51 part 4) and anything that is
      // not a data line are ignored
      if (!line.startsWith('data:')) return false
      const payload = line.slice(5).trim()
      if (!payload) return false
      if (payload === '[DONE]') return true
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(payload) as Record<string, unknown>
      } catch {
        return false
      }
      // a mid-stream error is a data event with a top-level error object
      // (row 51 part 5, OpenRouter; the same shape ends any preset's stream)
      if (obj['error']) {
        const e = obj['error'] as { code?: unknown; message?: unknown; type?: unknown } | string
        const errObj = typeof e === 'string' ? undefined : e
        throw mappedError({
          status: null,
          errorType: typeof errObj?.type === 'string' ? errObj.type : undefined,
          errorCode: typeof errObj?.code === 'string' || typeof errObj?.code === 'number' ? errObj.code : undefined,
          message: typeof errObj?.message === 'string' ? errObj.message : typeof e === 'string' ? e : undefined,
        })
      }
      const usage = obj['usage'] as RawUsage | undefined | null
      if (usage && typeof usage === 'object') {
        if (typeof usage.prompt_tokens === 'number') promptTokens = usage.prompt_tokens
        if (typeof usage.completion_tokens === 'number') completionTokens = usage.completion_tokens
        const rt = usage.completion_tokens_details?.reasoning_tokens
        if (typeof rt === 'number') {
          reasoningTokens = rt
          send({ requestId: req.requestId, done: false, reasoningTokens: rt })
          // row 51 part 2: OpenAI never streams reasoning text - the note
          // shows once, with the reported count
          if (preset === 'openai' && rt > 0 && !hiddenNoteSent) {
            hiddenNoteSent = true
            send({ requestId: req.requestId, done: false, reasoning: OPENAI_HIDDEN_REASONING_NOTE })
          }
        }
      }
      const choices = obj['choices'] as
        | Array<{ delta?: Record<string, unknown>; finish_reason?: string | null }>
        | undefined
      // the usage chunk of the OpenAI preset has EMPTY choices (row 51 part 2)
      const choice = Array.isArray(choices) ? choices[0] : undefined
      const delta = choice?.delta
      if (delta && typeof delta === 'object') {
        let reasoningDelta = ''
        if (preset === 'deepseek') {
          // delta.reasoning_content is the existing parser's field (row 51 part 4)
          const rc = delta['reasoning_content']
          const alt = delta['reasoning']
          reasoningDelta = typeof rc === 'string' && rc.length > 0 ? rc : typeof alt === 'string' ? alt : ''
        } else if (preset === 'openrouter') {
          reasoningDelta = openRouterReasoningDelta(delta)
        }
        // the OpenAI preset streams no reasoning text at all (part 2)
        if (reasoningDelta) {
          markFirst()
          send({ requestId: req.requestId, done: false, reasoning: reasoningDelta })
        }
        // row 52: a native tool call lifted out of the content
        if (delta['tool_calls'] !== undefined) {
          markFirst()
          nativeCalls.push(delta['tool_calls'])
        }
        const rawContent = delta['content']
        const content = typeof rawContent === 'string' ? rawContent : ''
        if (content) {
          fullText += content
          markFirst()
          send({ requestId: req.requestId, done: false, content })
        }
      }
      const finishReason = choice?.finish_reason
      if (!finishReasonSent && typeof finishReason === 'string' && finishReason.length > 0) {
        finishReasonSent = true
        if (preset === 'deepseek' && finishReason === 'insufficient_system_resource') {
          // the row's exact sentence (part 4)
          throw Object.assign(new Error('insufficient_system_resource'), {
            providerMapped: 'DeepSeek ran out of capacity, try again',
          })
        }
        if (preset === 'openrouter' && finishReason === 'error') {
          throw mappedError({ status: null })
        }
        send({
          requestId: req.requestId,
          done: false,
          finishReason: finishReason === 'stop' ? 'stop' : finishReason === 'length' ? 'length' : 'other',
        })
      }
      return false
    }

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (handleLine(line)) {
          sawDone = true
          break
        }
      }
      if (sawDone) break
    }
    buf += decoder.decode()
    // row 85 (F08): a final [DONE] without a trailing newline counts too
    if (!sawDone && buf.trim() && handleLine(buf)) sawDone = true
    // audit 55 F2: neither [DONE] nor a finish_reason arrived - the stream was
    // cut short; the partial text stays, the turn ends with the mapper's
    // "ended the response early" sentence instead of a clean done
    if (!sawDone && !finishReasonSent) throw mappedError({ status: null })
    // row 52: the assembled native calls, once, before done
    const calls = nativeCalls.calls()
    if (calls.length > 0) send({ requestId: req.requestId, done: false, toolCalls: calls })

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
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    }
    send({ requestId: req.requestId, done: true, stats })
  } catch (err) {
    if (ctrl.signal.aborted) {
      send({ requestId: req.requestId, done: true, stopped: true })
    } else {
      const mapped = (err as { providerMapped?: unknown }).providerMapped
      send({
        requestId: req.requestId,
        done: true,
        error: typeof mapped === 'string' ? mapped : err instanceof Error ? err.message : String(err),
      })
    }
  } finally {
    // audit 55 F9: after [DONE] or an error the rest of the body is never
    // read; cancel it so the connection is released now, not at GC
    if (reader) void reader.cancel().catch(() => undefined)
    releaseChat(req.requestId)
  }
}
