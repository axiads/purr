import { summaryOutputTokens } from '../../../../shared/checkpoint'
import { contextSafetyTokens, TOKEN_ESTIMATE_DIVISOR } from '../../../../shared/contextPolicy'
/* ============================================================
   The session summary (row 29, continuity design
   2.4 + 2.6 items 1/2/7): the session:compact IPC orchestration
   and the chat request's summary merge. Pattern of
   memory:extract (src/main/memoryExtract.ts): validation lives
   here, the handler never throws, an unknown session is a skip,
   not an error, and main NEVER writes the session itself (the
   renderer owns the persisted state). The budget is computed
   as the loop does (plan 2.5 item 1); the summary call is the
   one from src/main/domains/agent-runtime/internal/summary.ts.
   ============================================================ */
import type { ChatRequest } from '../../../../shared/contracts/providers'
import type { HistoryMessage } from '../../../../shared/contracts/agent'
import type { HistorySource } from '../../../../shared/history'
import type { SessionCompactResult, SessionSummary } from '../../../../shared/summary'
import {
  SESSION_SUMMARY_TRIGGER, buildSummaryRequest, cleanSummary,
  normalizeSummaryField, selectForSessionSummary, sessionItems, applySessionSummary,
} from '../../../../shared/summary'
import { budgetContextWindow, isReasoningLevel, modelKey, resolveParams } from '../../../../shared/modelConfig'
import { MAX_TURN_TOKENS } from '../../safety/index'
import { allocateTurnTokens, contextBudget, estimateTokens } from './context'
import { callSummaryModel } from './summary'
import { pickEngine } from './loop'
import { getSettings, loadState } from '../../memory/index'

const pendingCompactions = new Map<string, AbortController>()
const compactionKey = (owner: number, id: string): string => `${owner}:${id}`

export function cancelSessionCompaction(requestId: unknown, owner = 0): boolean {
  if (typeof requestId !== 'string') return false
  const controller = pendingCompactions.get(compactionKey(owner, requestId))
  if (!controller) return false
  controller.abort()
  return true
}

export function cancelOwnedCompactions(owner: number): void {
  for (const [key, controller] of pendingCompactions) if (key.startsWith(`${owner}:`)) controller.abort()
}

interface StoredSession {
  messages?: unknown
  reasoning?: unknown
  summary?: unknown
}

/** The persisted session.summary, validated; null when absent, malformed or
    corrupted. A coveredCount larger than the session's message count (a
    corrupted file, plan 2.6 item 1) clears the summary: it is not used. */
function parseStoredSummary(raw: unknown, messageCount: number): SessionSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as { text?: unknown; coveredCount?: unknown; createdAt?: unknown; source?: unknown }
  const text = typeof o.text === 'string' ? o.text.trim() : ''
  const coveredCount = typeof o.coveredCount === 'number' && Number.isFinite(o.coveredCount)
    ? Math.floor(o.coveredCount)
    : -1
  if (!text || coveredCount < 0 || coveredCount > messageCount) return null
  return {
    text,
    coveredCount,
    createdAt: typeof o.createdAt === 'number' && Number.isFinite(o.createdAt) ? o.createdAt : Date.now(),
    source: o.source === 'manual' ? 'manual' : 'auto',
  }
}

/**
 * The session:compact decision (plan 2.6 item 7), on the persisted session
 * (the renderer flushes persistence first): selectForSessionSummary on
 * messages.slice(0, upTo); the budget as the loop does (2.5 item 1); unless
 * manual, skipped 'below-threshold' when the uncapped entries after
 * coveredCount estimate at most SESSION_SUMMARY_TRIGGER * usableTokens;
 * otherwise one summary call. Never throws: every failure is skipped
 * 'failed', and an unknown session or payload is skipped 'nothing' (the
 * request goes as today). Main never writes the session itself.
 */
export async function compactSession(req: unknown, owner = 0): Promise<SessionCompactResult> {
  const requestId = req && typeof req === 'object' ? (req as { requestId?: unknown }).requestId : undefined
  const key = typeof requestId === 'string' && /^[\w-]{1,128}$/.test(requestId) ? compactionKey(owner, requestId) : null
  if (key && pendingCompactions.has(key)) return { skipped: 'failed' }
  const controller = new AbortController()
  if (key) pendingCompactions.set(key, controller)
  try {
    const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {}
    const sessionId = typeof r.sessionId === 'string' ? r.sessionId : ''
    if (!sessionId) return { skipped: 'nothing' }
    const upToRaw = typeof r.upTo === 'number' && Number.isFinite(r.upTo) ? Math.floor(r.upTo) : -1
    if (upToRaw < 0) return { skipped: 'nothing' }
    const manual = r.manual === true

    const persisted = await loadState()
    if (controller.signal.aborted) return { skipped: 'cancelled' }
    const sessions = Array.isArray(persisted?.sessions) ? persisted.sessions : []
    const raw = sessions.find((x) => !!x && typeof x === 'object' && (x as { id?: unknown }).id === sessionId)
    if (!raw || typeof raw !== 'object') return { skipped: 'nothing' }
    const session = raw as StoredSession
    const messages = (Array.isArray(session.messages) ? session.messages : []) as HistorySource[]
    const upTo = Math.min(upToRaw, messages.length)
    const prev = parseStoredSummary(session.summary, messages.length)


    const settings = persisted?.settings ?? getSettings()
    const picked = await pickEngine(persisted?.selectedProvider ?? null, persisted?.selectedModel ?? null, settings.defaultModel)
    if (controller.signal.aborted) return { skipped: 'cancelled' }
    if (!picked) return { skipped: 'failed' }
    const { provider, model } = picked
    // row 14: the session's reasoning, read from the persisted session like
    // the loop reads it
    const sessionReasoning = isReasoningLevel(session.reasoning) ? session.reasoning : null
    const cfg = (settings.modelConfigs ?? []).find((c) => c.key === modelKey(provider.id, model))
    // plan 2.6 item 7: the budget computed as the loop does (2.5 item 1);
    // Use the same initial agent reply allocation; the summary request
    // is fitted separately with its own output cap.
    const resolved = resolveParams(cfg, sessionReasoning, undefined, 'agent')
    const windowForBudget = budgetContextWindow(resolved.contextWindow, picked.meta?.contextLength, picked.meta?.contextMax)
    const reserveTokens = contextSafetyTokens(windowForBudget)
    const budget = contextBudget(windowForBudget, reserveTokens,
      allocateTurnTokens(windowForBudget, reserveTokens, resolved.maxTokens ?? MAX_TURN_TOKENS))

    const sel = selectForSessionSummary(messages.slice(0, upTo), prev, budget.windowTokens)
    if (sel.items.length === 0) return { skipped: 'nothing' }

    if (!manual) {
      const prevCount = prev?.coveredCount ?? 0
      const entries = sessionItems(messages.slice(0, upTo), prevCount, upTo)
      const est = estimateTokens(entries.map((t) => ({ role: 'user' as const, content: t })), TOKEN_ESTIMATE_DIVISOR)
      if (est <= SESSION_SUMMARY_TRIGGER * budget.usableTokens) return { skipped: 'below-threshold' }
    }

    const maxChars = Math.max(0, (budget.windowTokens - budget.reserveTokens - summaryOutputTokens(budget.windowTokens) - 128) * TOKEN_ESTIMATE_DIVISOR)
    const summaryReq = buildSummaryRequest(prev?.text ?? null, sel.items, maxChars)
    const requestId = `summary-${sessionId}-${Date.now()}`
    let text: string | null = null
    for (let attempt = 0; attempt < 2 && text === null; attempt++) {
    const rawAnswer = await callSummaryModel({
      provider,
      model,
      messages: summaryReq,
      requestId,
      signal: controller.signal,
      budgetWindow: budget.windowTokens,
      reserveTokens: budget.reserveTokens,
      divisor: TOKEN_ESTIMATE_DIVISOR,
      // plan 2.6 item 5: the same contextWindow the run or chat request
      // would carry; no run slot to abort through, the timeout ends it
      contextWindow: resolved.contextWindow,
    })
    if (controller.signal.aborted) return { skipped: 'cancelled' }
    text = rawAnswer !== null ? cleanSummary(rawAnswer) : null
    }
    if (text === null) return { skipped: 'failed' }
    // no gain (plan 2.4 edge case): a summary at least as long as the
    // messages it replaces is discarded
    // review 1: a rolling summary replaces the previous summary too
    const replacedChars = sel.items.reduce((n, s) => n + s.length, 0) + (prev?.text.length ?? 0)
    if (text.length >= replacedChars) return { skipped: 'no-gain' }

    return {
      summary: {
        text,
        coveredCount: sel.upTo,
        createdAt: Date.now(),
        source: manual ? 'manual' : 'auto',
      },
    }
  } catch {
    // never throws (plan 2.6 item 7): every failure is the 'failed' skip
    return { skipped: 'failed' }
  } finally {
    if (key && pendingCompactions.get(key) === controller) pendingCompactions.delete(key)
  }
}

/**
 * Row 29 (plan 2.6 item 2): the chat request carries the session summary as
 * its own field (ChatRequest.summary); main validates it exactly like the
 * agent request's (normalizeSummaryField) and merges it into the messages
 * before the provider sees them: the summary block goes in front of the
 * first history entry (or of the trailing prompt when the history is
 * empty), so the history caps never cut it and two user messages never
 * follow each other. A request without a valid summary comes back
 * byte-identical.
 */
export function applyChatSummary(req: ChatRequest): ChatRequest {
  const summary = normalizeSummaryField(req.summary)
  if (summary === null) return req
  const messages = Array.isArray(req.messages) ? req.messages : []
  const head = messages.filter((m) => m && m.role === 'system')
  const rest = messages.filter((m) => m && m.role !== 'system')
  if (rest.length === 0) return req
  const last = rest[rest.length - 1]
  const hasPrompt = last.role === 'user'
  const history = (hasPrompt ? rest.slice(0, -1) : rest) as HistoryMessage[]
  const prompt = hasPrompt ? last.content : undefined
  const region = applySessionSummary(history, summary, prompt)
  return { ...req, messages: [...head, ...region] }
}