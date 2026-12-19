/* workspace: the memory extraction triggers (session leave, every few
   messages, window close, explicit remember) */
import { flushPersist, api, toast } from '../../../shell'
import { cur, state } from './state'
import type { Session } from './state'
import { detectMemoryIntent } from '../../../../../shared/memoryIntent'
/* row 03: switching away from a session extracts its durable facts in the
   background (plan 1.3). The debounced persist is flushed first so main
   reads the messages just written (decision (c)); every failure is silent:
   a memory that misses one session is fine. */
export function extractFactsOnLeave(sessionId: string): void {
  void (async () => {
    try {
      await flushPersist()
      await api.memory.extract({ sessionId })
    } catch { /* best-effort */ }
  })()
}

/* row 42 part 20: besides the session switch and the window close (row 03)
   and the run done (main), the background extraction also runs after every
   6 new counted text messages of the current session. The renderer marks
   the trigger here; main's gates decide (the 4-message threshold, the 60 s
   per-session throttle, the in-flight set), so a slipped trigger is
   best-effort and silent, and two runs never overlap for one session. */
const EXTRACT_EVERY_MESSAGES = 6
const extractTriggerCounts = new Map<string, number>()

export function maybeExtractCurrent(): void {
  const s = cur()
  if (!s) return
  let counted = 0
  for (const m of s.messages) {
    if (m.kind === 'text' && (m.role === 'user' || m.role === 'agent')) counted++
  }
  const last = extractTriggerCounts.get(s.id) ?? 0
  if (counted - last < EXTRACT_EVERY_MESSAGES) return
  extractTriggerCounts.set(s.id, counted)
  void (async () => {
    try {
      // main reads the messages just written (the extractFactsOnLeave pattern)
      await flushPersist()
      await api.memory.extract({ sessionId: s.id })
    } catch { /* best-effort, silent (row 03) */ }
  })()
}

/* row 42 part 18: the deterministic intent detection (shared/memoryIntent)
   saves the fact at once in the plain chat path. Fire-and-forget: the model's
   answer streams normally whatever the save does. 2026-12-18: a refused add
   (budget full) tells the user which zone is full instead of staying silent;
   a duplicate refreshes the entry and stays silent, a failure is best-effort.
   The scope follows remember_fact's rule: the session's project when it has
   one, else global. */
export function maybeSaveRemembered(s: Session, text: string): void {
  const fact = detectMemoryIntent(text)
  if (fact === null) return
  void (async () => {
    try {
      const res = await api.memory.add({
        fact,
        projectId: typeof s.projectId === 'string' && s.projectId ? s.projectId : null,
      })
      if (res.status === 'added') toast('Saved to memory')
      else if (res.status === 'refused' && res.refusal) {
        const zone = res.refusal.target === 'user' ? 'User profile' : 'Notes'
        toast(`${zone} is full (${res.refusal.used.toLocaleString('en-US')} / ${res.refusal.budget.toLocaleString('en-US')} characters); the fact was not saved`)
      }
    } catch { /* best-effort: the answer still streams */ }
  })()
}

// row 03: best-effort extraction of the current session when the window
// closes. The pending debounced persist is flushed by shell/persist.ts's own
// beforeunload handler, registered earlier; an unconditional flushPersist
// here would write the renderer's snapshot over whatever reached the store
// since the last change (it broke row46-5 of test-projects-ui).
window.addEventListener('beforeunload', () => {
  const id = state.currentId
  if (!id) return
  void api.memory.extract({ sessionId: id }).catch(() => undefined)
})
