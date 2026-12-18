import { summaryOutputTokens } from '../../../../shared/checkpoint'
import { contextSafetyTokens, TOKEN_ESTIMATE_DIVISOR } from '../../../../shared/contextPolicy'
/* ============================================================
   The summary model call (row 29, continuity design
   2.4 + 2.6 items 3/5): the provider streams, the timeout and
   the abort live here; every pure piece (SUMMARY_PROMPT, the
   request builder, the cleaning, the orchestration) is in
   src/shared/summary.ts, which the renderer may import. Never
   throws: a failed, empty, stopped or timed-out call answers
   null and the caller keeps the deterministic path (plan 2.4
   fallback rule).
   ============================================================ */
import type { ChatChunk, ChatRequest, ProviderInfo } from '../../../../shared/contracts/providers'
import type { ChatMessage } from '../../../../shared/contracts/types'
import { contextBudget, fitTurnTokens, DEFAULT_CONTEXT_WINDOW } from './context'
import { SUMMARY_TIMEOUT_MS } from '../../../../shared/summary'
import { stopChat } from '../../providers/pure'
import { streamFor } from '../../providers/pure'

export interface SummaryCallParams {
  signal?: AbortSignal
  budgetWindow?: number
  reserveTokens?: number
  divisor?: number
  provider: ProviderInfo
  model: string
  /** the request buildSummaryRequest built (SUMMARY_PROMPT system + items) */
  messages: ChatMessage[]
  /** summary-<runId|sessionId>-<n> (plan 2.6 item 5); the id engine:stop
      cancels while the call streams */
  requestId: string
  /** the same contextWindow the run or chat request would carry, so Ollama
      does not reload the model with another num_ctx (plan 2.6 item 5) */
  contextWindow?: number
  /** the run's current-request slot: set while the call streams so
      agent:stop aborts it (plan 2.6 item 5); the session-summary caller
      omits it (that call ends only by its answer or the timeout) */
  setCurrent?: (requestId: string | null) => void
  /** defaults to SUMMARY_TIMEOUT_MS */
  timeoutMs?: number
}

/**
 * One summary model call with a context-sized output target, reasoning 'off' (a
 * summary does not need thinking, and thinking tokens would eat the cap),
 * no sampling override, its own requestId, SUMMARY_TIMEOUT_MS. Collects the
 * answer text; answers null on a transport error, a stop, an empty answer
 * or the timeout (the request id is stopChat-ed on the timeout).
 */
export async function callSummaryModel(p: SummaryCallParams): Promise<string | null> {
  if (p.signal?.aborted) return null
  const timeoutMs = typeof p.timeoutMs === 'number' && Number.isFinite(p.timeoutMs) && p.timeoutMs > 0
    ? p.timeoutMs
    : SUMMARY_TIMEOUT_MS
  const wanted = summaryOutputTokens(p.budgetWindow ?? p.contextWindow)
  const outputTokens = fitTurnTokens(p.messages,
    contextBudget(p.budgetWindow ?? p.contextWindow ?? DEFAULT_CONTEXT_WINDOW, p.reserveTokens ?? contextSafetyTokens(p.budgetWindow ?? p.contextWindow), wanted),
    wanted, p.divisor ?? TOKEN_ESTIMATE_DIVISOR)
  if (outputTokens === 0) return null
  const req: ChatRequest = {
    requestId: p.requestId,
    providerId: p.provider.id,
    model: p.model,
    messages: p.messages,
    maxTokens: outputTokens,
    reasoning: 'off',
  }
  if (typeof p.contextWindow === 'number' && Number.isFinite(p.contextWindow)) req.contextWindow = p.contextWindow
  try { p.setCurrent?.(p.requestId) } catch { /* the slot is best-effort */ }
  let text = ''
  let failed = false
  let onAbort: (() => void) | undefined
  try {
    await new Promise<void>((resolveInner) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        failed = true
        stopChat(p.requestId)
        resolveInner()
      }, timeoutMs)
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveInner()
      }
      const send = (chunk: ChatChunk): void => {
        if (chunk.content) text += chunk.content
        if (chunk.stopped || chunk.error || chunk.finishReason === 'length' || chunk.toolCalls?.length) failed = true
        if (chunk.done || chunk.error || chunk.stopped) finish()
      }
      onAbort = () => { failed = true; stopChat(p.requestId); finish() }
      p.signal?.addEventListener('abort', onAbort, { once: true })
      if (p.signal?.aborted) { onAbort(); return }
      // row 33: cheia endpoint-ului vine prin streamFor, nu prin adapter direct
      void streamFor(p.provider, req, send)
        .then(finish)
        .catch(() => { failed = true; finish() })
    })
  } finally {
    if (onAbort) p.signal?.removeEventListener('abort', onAbort)
    try { p.setCurrent?.(null) } catch { /* best-effort */ }
  }
  if (failed) return null
  const answer = text.trim()
  return answer.length > 0 ? answer : null
}