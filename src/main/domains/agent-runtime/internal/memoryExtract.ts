/* ============================================================
   Background fact extraction (row 03): the model call behind
   memory:extract. Reuses the loop's engine pick (pickEngine) and
   the provider streams with maxTokens: EXTRACT_MAX_TOKENS and its
   own requestId extract-<sessionId>-<ts>, so it is abortable like
   any chat request. Every failure is silent and every unknown
   input is { extracted: 0 }: memory is a convenience, never a
   blocker for a run or a session switch (row 03 decision (c)).
   ============================================================ */
import type { ChatChunk, ChatRequest, ProviderInfo } from '../../../../shared/contracts/providers'
import type { ChatMessage, PersistedState } from '../../../../shared/contracts/types'
import { isAnyRunActive, pickEngine } from './loop'
// 2026-12-17: the explicit-forget guard of the memory tools (skillMemoryTools)
import { isForgetSession } from './tools/skillMemoryTools'
import { streamFor } from '../../providers/index'
import {
  EXTRACT_MAX_TOKENS, EXTRACT_PROMPT,
  applyOps, curatorEditableIds, extractThrottleAllows, formatMemoryBlock, getSettings,
  listFacts, loadState, meetsExtractThreshold, parseOps,
} from '../../memory/index'

export interface ExtractResult {
  extracted: number
}

/* Per app session, never persisted (row 03 decision (b)): after a restart a
   session may extract once more (the threshold restarts from 0) and the
   dedupe in addFact absorbs the repeat. Both maps are marked at TRIGGER
   time, before the model call: a slow or failing engine cannot let a second
   trigger slip in inside the 60 s window. */
const lastExtractAt = new Map<string, number>()
const lastExtractCount = new Map<string, number>()

/* row 42 part 20: never two extraction runs at once for one session - the
   60 s throttle can expire while a slow model call is still going, and the
   every-6-messages trigger adds more chances; the in-flight set refuses a
   second run for the same session until the first settles. Per app session,
   like the two maps above. */
const inFlight = new Set<string>()

/* The conversation cap for one extraction request: a very long session must
   not overflow the local model's context. The newest messages win. */
const CONVERSATION_MAX_CHARS = 12_000

interface SessionMessage {
  role?: unknown
  kind?: unknown
  text?: unknown
}

/** The text messages of roles user/agent: what counts and what is sent (decision (c)). */
function countedMessages(raw: unknown): SessionMessage[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((m): m is SessionMessage =>
    !!m && typeof m === 'object'
    && (m as { kind?: unknown }).kind === 'text'
    && ((m as { role?: unknown }).role === 'user' || (m as { role?: unknown }).role === 'agent'),
  )
}

/** "user: ... / agent: ..." lines, newest kept when over the cap. */
function buildConversation(messages: SessionMessage[]): string {
  const lines = messages.map((m) => {
    const role = m.role === 'user' ? 'user' : 'agent'
    const text = typeof m.text === 'string' ? m.text.replace(/\s+/g, ' ').trim() : ''
    return `${role}: ${text}`
  })
  let text = lines.join('\n')
  if (text.length > CONVERSATION_MAX_CHARS) {
    const tail = text.slice(text.length - CONVERSATION_MAX_CHARS)
    const nl = tail.indexOf('\n')
    text = nl === -1 ? tail : tail.slice(nl + 1)
  }
  return text
}

/** One model call with the extraction prompt; collects the reply text, never throws. */
async function callExtractor(
  provider: ProviderInfo,
  model: string,
  conversation: string,
  requestId: string,
): Promise<string> {
  const messages: ChatMessage[] = [
    { role: 'system', content: EXTRACT_PROMPT },
    { role: 'user', content: conversation },
  ]
  const req: ChatRequest = { requestId, providerId: provider.id, model, messages, maxTokens: EXTRACT_MAX_TOKENS }
  let text = ''
  await new Promise<void>((resolveInner) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolveInner()
    }
    const send = (chunk: ChatChunk): void => {
      if (chunk.content) text += chunk.content
      if (chunk.done || chunk.error || chunk.stopped) finish()
    }
    // row 33: cheia endpoint-ului vine prin streamFor, nu prin adapter direct
    void streamFor(provider, req, send).then(finish).catch(finish)
  })
  return text
}

/**
 * Extracts durable facts from one session's persisted conversation. Gates,
 * in order: a usable sessionId, the 60 s per-session throttle, the session
 * exists, >= 4 new counted messages since its last extraction. Auto facts
 * take the session's project as scope when it resolves to an existing
 * project, else global (decision (c)). Returns { extracted: 0 } for every
 * refusal and every failure.
 */
export async function extractFactsForSession(sessionId: unknown): Promise<ExtractResult> {
  try {
    if (typeof sessionId !== 'string' || !sessionId) return { extracted: 0 }
    // 2026-12-17: an explicit forget_fact guards the session - the very
    // conversation that asked for the deletion would re-extract the deleted
    // facts. remember_fact lifts the guard; the trigger is not consumed.
    if (isForgetSession(sessionId)) return { extracted: 0 }
    const now = Date.now()
    if (!extractThrottleAllows(lastExtractAt.get(sessionId), now)) return { extracted: 0 }

    const persisted: PersistedState | null = await loadState()
    const sessions = Array.isArray(persisted?.sessions) ? persisted.sessions : []
    const raw = sessions.find((x) => !!x && typeof x === 'object' && (x as { id?: unknown }).id === sessionId)
    if (!raw || typeof raw !== 'object') return { extracted: 0 }
    const session = raw as { messages?: unknown; projectId?: unknown }

    const messages = countedMessages(session.messages)
    const count = messages.length
    const lastCount = lastExtractCount.get(sessionId) ?? 0
    if (!meetsExtractThreshold(lastCount, count)) return { extracted: 0 }

    // row 80: never while an agent run is active - the extraction's model
    // request would compete with the run's turn on a one-request engine and
    // leave the run waiting with nothing on screen. The trigger is not
    // consumed: the run's own done triggers the extraction again.
    if (isAnyRunActive()) return { extracted: 0 }

    // row 42 part 20: a run for this session is still going (a slow model
    // call outlived the 60 s throttle): refuse the second one
    if (inFlight.has(sessionId)) return { extracted: 0 }

    // the trigger fires here, whatever the model does with it
    const prevAt = lastExtractAt.get(sessionId)
    lastExtractAt.set(sessionId, now)
    lastExtractCount.set(sessionId, count)
    inFlight.add(sessionId)
    try {
      const fresh = messages.slice(Math.min(lastCount, count))
      const conversation = buildConversation(fresh)
      if (!conversation.trim()) return { extracted: 0 }

      // scope: the session's project when it resolves to an existing project,
      // else global. The curator also sees the current memory of that scope
      // (2026-12-17), so its update/delete operations can only name the facts
      // it was shown.
      const projectIdRaw = typeof session.projectId === 'string' ? session.projectId : null
      const projectExists = projectIdRaw !== null
        && (persisted?.projects ?? []).some((p) => !!p && typeof p === 'object' && (p as { id?: unknown }).id === projectIdRaw)
      const scope = projectExists ? (projectIdRaw as string) : 'global'
      const memoryFacts = await listFacts(scope)
      const userContent = `${conversation}\n\n${formatMemoryBlock(memoryFacts)}`

      const settings = persisted?.settings ?? getSettings()
      const picked = await pickEngine(persisted?.selectedProvider ?? null, persisted?.selectedModel ?? null, settings.defaultModel)
      if (!picked) return { extracted: 0 }
      const { provider, model } = picked

      // row 80: checked again right before the request (the engine pick
      // above probes, and a run may have started meanwhile); the trigger is
      // given back, so the run's done extracts these messages
      if (isAnyRunActive()) {
        if (prevAt === undefined) lastExtractAt.delete(sessionId)
        else lastExtractAt.set(sessionId, prevAt)
        if (lastCount === 0) lastExtractCount.delete(sessionId)
        else lastExtractCount.set(sessionId, lastCount)
        return { extracted: 0 }
      }
      const requestId = `extract-${sessionId}-${now}`
      const text = await callExtractor(provider, model, userContent, requestId)

      // the curator manages the memory it was shown: adds, updates and
      // deletes, capped per run; update/delete only on the auto facts of the
      // block above (owner 2026-12-18: the user's explicit facts are kept)
      const ops = parseOps(text, curatorEditableIds(memoryFacts))
      return { extracted: await applyOps(ops, scope) }
    } finally {
      inFlight.delete(sessionId)
    }
  } catch {
    // silent on failure (row 03): a memory that never extracts is still a memory
    return { extracted: 0 }
  }
}