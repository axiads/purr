/* chat: the session summary (marker, clear, auto compact, the Compact
   button) */
import type { Session } from '../../workspace'
import type { SessionSummary } from '../../../../../shared/summary'
import { schedulePersist, flushPersist, api, toast } from '../../../shell'
import { cur, nid } from '../../workspace'
import { engine, renderEngine } from '../../providers'
import { SESSION_KEEP_RECENT } from '../../../../../shared/summary'
import { renderMessages } from './messages'
import { updateSendState } from './composer'
import { scheduleComposerMeter, setServerCtx } from './meter'
let manualCompaction: { sessionId: string; requestId: string; controller: AbortController } | null = null

/* engine.running blocks Send in every session while a manual compaction
   runs, so Stop (and Esc) must reach it from any session, and deleting its
   session stops it (onlySession). */
export function hasManualCompaction(): boolean { return manualCompaction !== null }

export function stopManualCompaction(onlySession?: string): boolean {
  if (!manualCompaction) return false
  if (onlySession !== undefined && manualCompaction.sessionId !== onlySession) return false
  manualCompaction.controller.abort()
  void api.session.cancelCompact(manualCompaction.requestId).catch(() => undefined)
  return true
}

/* ---------------- session summary (row 29) ---------------- */

/** The session's valid summary, or null: a summary whose text is blank or
    whose coveredCount is not a count of leading messages (a corrupted file,
    plan 2.6 item 1) is cleared from the session and treated as none. */
export function activeSummary(s: Session | null | undefined): SessionSummary | null {
  if (!s || !s.summary || typeof s.summary !== 'object') return null
  const sum = s.summary
  const text = typeof sum.text === 'string' ? sum.text.trim() : ''
  const count = typeof sum.coveredCount === 'number' && Number.isFinite(sum.coveredCount)
    ? Math.floor(sum.coveredCount)
    : -1
  if (!text || count < 0 || count > s.messages.length) {
    s.summary = undefined
    return null
  }
  if (sum.text !== text) s.summary = { ...sum, text }
  return s.summary
}

/** How many leading messages the session's summary covers (0 = none). */
export function coveredCount(s: Session): number {
  return activeSummary(s)?.coveredCount ?? 0
}

/** The collapsed marker after message coveredCount - 1 (plan 2.6 item 8):
    the summary line, the text inside, "Clear summary" as an .act. The id
    distinguishes it from the reasoning blocks, which are details.summary-box
    too. */
export function summaryMarkerEl(summary: SessionSummary, s: Session): HTMLElement {
  const det = document.createElement('details')
  det.className = 'summary-box'
  det.id = 'convSummaryMarker'
  const sum = document.createElement('summary')
  sum.textContent = `Conversation compacted · ${summary.coveredCount} messages summarized`
  det.appendChild(sum)
  const body = document.createElement('div')
  body.className = 'reasoning-body'
  body.textContent = summary.text
  det.appendChild(body)
  const clear = document.createElement('button')
  clear.className = 'act'
  clear.textContent = 'Clear summary'
  clear.addEventListener('click', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    clearSessionSummary(s)
  })
  det.appendChild(clear)
  return det
}

/** Plan 2.4: nothing is deleted; clearing the summary only changes what the
    next request sends (the full history again, still capped by section 1). */
function clearSessionSummary(s: Session): void {
  s.summary = undefined
  setServerCtx(null)
  scheduleComposerMeter()
  // review 1: without this the automatic check of the next send would build a
  // new summary at once whenever the history is above the trigger, and the
  // request would not carry the full history the plan promises (2.4)
  skipAutoCompactOnce.add(s.id)
  schedulePersist()
  renderMessages()
}

/** Row 29 (plan 2.6 item 7): the automatic check; a summary main made is
    stored on the session (the renderer owns persistence), a skip or a
    failure changes nothing and the request goes as today. */
const skipAutoCompactOnce = new Set<string>()

export async function autoCompactSession(s: Session, upTo: number, pending?: { requestId: string; signal: AbortSignal }): Promise<void> {
  if (skipAutoCompactOnce.delete(s.id)) return
  try {
    await flushPersist()
    if (pending?.signal.aborted) return
    const r = await api.session.compact({ sessionId: s.id, upTo, manual: false, ...(pending ? { requestId: pending.requestId } : {}) })
    if (pending?.signal.aborted) return
    if (r && typeof r === 'object' && 'summary' in r && r.summary && typeof r.summary.text === 'string' && r.summary.text.trim()) {
      s.summary = r.summary
      setServerCtx(null)
      scheduleComposerMeter()
      schedulePersist()
      renderMessages()
    }
  } catch { /* the request goes as today */ }
}

/** Row 29 (plan 2.6 items 5/8): the Compact button runs the session summary
    now; engine.running stays set (Send disabled) while the call waits for
    its answer or the timeout, and the toasts are the three the row names. */
export async function compactConversation(): Promise<void> {
  const s = cur()
  if (!s || engine.running) return
  // row 45 part 8: the guard the removed Compact button's disabled state
  // carried (row 29): with fewer than SESSION_KEEP_RECENT + 2 uncovered
  // messages there is nothing to compact
  if (s.messages.length - coveredCount(s) < 3) {
    toast('Nothing to compact')
    return
  }
  const pending = { sessionId: s.id, requestId: nid('compact'), controller: new AbortController() }
  manualCompaction = pending
  engine.running = true
  updateSendState()
  renderEngine()
  try {
    await flushPersist()
    if (pending.controller.signal.aborted) { toast('Conversation compaction stopped'); return }
    const r = await api.session.compact({ sessionId: s.id, upTo: s.messages.length, manual: true, requestId: pending.requestId })
    if (pending.controller.signal.aborted) { toast('Conversation compaction stopped'); return }
    if (r && typeof r === 'object' && 'summary' in r && r.summary && typeof r.summary.text === 'string' && r.summary.text.trim()) {
      s.summary = r.summary
      setServerCtx(null)
      scheduleComposerMeter()
      schedulePersist()
      renderMessages()
      toast('Conversation compacted')
    } else {
      const skipped = r && typeof r === 'object' && 'skipped' in r ? String(r.skipped) : 'failed'
      if (skipped === 'nothing' || skipped === 'no-gain') toast('Nothing to compact')
      else toast('Could not compact the conversation', '!')
    }
  } catch {
    toast('Could not compact the conversation', '!')
  } finally {
    if (manualCompaction === pending) manualCompaction = null
    engine.running = false
    updateSendState()
    renderEngine()
  }
}
