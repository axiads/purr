/* chat: the run card actions (undo, card update in place, stop, regenerate,
   delete) */
import type { RunMsg } from './types'
import { state } from '../../workspace'
import { toast, api, flushPersist, $$, schedulePersist } from '../../../shell'
import { engine, renderEngine } from '../../providers'
import { renderMessages } from './messages'
import { progressOf, visiblePlanSteps, stepInner } from './runActivity'
import { startAgentRun } from './agentRuns'
import { queueWhileBooting } from './engineStates'
/**
 * Row 10 (§4.4): the Undo changes click. The run id and the session id go
 * to main; main reads the work folder from the persisted session, the
 * renderer never sends a path. The toast counts restored files, names the
 * skip reasons and appends the shell line when the run ran a shell command.
 * On success the message is marked undone and persisted, so the button
 * disappears and stays gone across a restart. Returns whether the undo was
 * processed (false re-enables the button through a re-render).
 */
export async function undoRunChanges(m: RunMsg): Promise<boolean> {
  if (!m.agentRunId) return false
  const s = state.sessions.find((x) => x.messages.includes(m))
  if (!s) {
    toast('Could not undo the changes: the session is gone.', '!')
    return false
  }
  let res
  try {
    res = await api.agent.undo({ runId: m.agentRunId, sessionId: s.id })
  } catch (e) {
    toast(`Could not undo the changes: ${e instanceof Error ? e.message : String(e)}`, '!')
    return false
  }
  if (!res.ok) {
    toast(res.error ?? 'Could not undo the changes.', '!')
    return false
  }
  let msg: string
  if (res.skipped.length === 0) {
    msg = `Changes undone: ${res.restored} file(s) restored`
  } else {
    const reasons = [...new Set(res.skipped.map((k) => k.reason))].join(', ')
    msg = `${res.restored} restored, ${res.skipped.length} skipped (${reasons})`
  }
  // decision 8: run_shell effects are not reverted, and the toast says so
  if (res.shellNotReverted) msg += ' Shell commands are not reverted.'
  // row 43: the undone state goes out right now, not through the 300 ms
  // debounce: the user may restart immediately after an undo (the V21 check
  // reloads right after the toast) and a debounce timer dies with the page,
  // bringing the Undo button back. Flush before the toast so the state is
  // durable before anyone is told; a failed store write must not hide the
  // undo that already happened on disk.
  m.undone = true
  try {
    await flushPersist()
  } catch { /* the files are restored; the toast still goes out */ }
  toast(msg, res.skipped.length === 0 ? '✓' : '!')
  renderMessages()
  return true
}

function updateRunCard(m: RunMsg): void {
  const msgs = $$('#messages .msg')
  const last = msgs[msgs.length - 1]
  if (!last) return
  const card = last.querySelector('.run-card')
  if (!card) return
  const fill = card.querySelector('.run-bar > div')
  if (fill) (fill as HTMLElement).style.width = progressOf(m) + '%'
  // row 48 part 8: the stepper carries the plan steps only (the same filter
  // renderRun applies), so the row mapping stays index-aligned
  const planSteps = visiblePlanSteps(m)
  const rows = card.querySelectorAll('.s-step')
  planSteps.forEach((st, i) => {
    const row = rows[i]
    if (!row) return
    row.className = 's-step ' + st.state
    row.innerHTML = stepInner(st)
    ;(row as HTMLElement).title = st.label
  })
  const lines = card.querySelectorAll('.s-line')
  lines.forEach((ln, i) => ln.className = 's-line' + (planSteps[i] && planSteps[i].state === 'done' ? ' done' : ''))
  const detail = card.querySelector('.run-detail')
  if (detail) {
    const active = m.steps.find((s) => s.state === 'active')
    const lastDone = [...m.steps].reverse().find((s) => s.state === 'done')
    detail.textContent = active ? active.detail : (lastDone ? lastDone.detail : '')
  }
}

/* ---------------- multi-step run (offline demo) ---------------- */

const RUNNING = new Map<string, { aborted: boolean }>()

/** Owner 2026-12-19: the ended card's footer regenerate - the card is replaced
    by a new run of the same request (the same text the card carries in its
    retryText, the user's images included), so the answer comes back at the
    same place instead of stacking below it. */
export function regenerateRun(m: RunMsg): void {
  const s = state.sessions.find((x) => x.messages.includes(m))
  if (!s) {
    toast('Could not regenerate: the session is gone.', '!')
    return
  }
  // review row 48 (S3): one run at a time, as the composer's send path
  if (engine.running) {
    toast('A run is active; stop it first or wait for it to end.', '!')
    return
  }
  const text = m.retryText ?? m.title
  const i = s.messages.indexOf(m)
  if (i < 0 || !text) {
    toast('Could not regenerate: the request is gone.', '!')
    return
  }
  // the user message before the card feeds the new run (its images included)
  let j = i - 1
  while (j >= 0 && !(s.messages[j].kind === 'text' && s.messages[j].role === 'user')) j--
  const prev = j >= 0 ? s.messages[j] : undefined
  const images = prev && prev.kind === 'text' ? prev.images ?? [] : []
  const upTo = j >= 0 ? j : s.messages.length
  const dropCard = (): void => {
    s.messages.splice(i, 1)
    renderMessages()
    schedulePersist()
  }
  // row 83: the engine purr manages is starting: the run waits and goes out
  // when the model answers, as the composer's send does
  if (queueWhileBooting(s, text, upTo, images, startAgentRun)) {
    dropCard()
    return
  }
  // with no model connected the card stays: a regenerate that cannot run must
  // not delete the answer it was asked to replace
  if (!engine.online) {
    toast('No model connected', '!')
    return
  }
  dropCard()
  void startAgentRun(s, text, upTo, images)
}

/** Owner 2026-12-19: the ended card's footer delete - the card leaves the
    session history for good; the debounced persist writes the shorter list. */
export function deleteRun(m: RunMsg): void {
  const s = state.sessions.find((x) => x.messages.includes(m))
  if (!s) return
  const i = s.messages.indexOf(m)
  if (i < 0) return
  s.messages.splice(i, 1)
  renderMessages()
  schedulePersist()
}

export function stopRun(m: RunMsg): void {
  if (m.agentRunId) {
    // real agent run: main cancels stream and loop together; the done(stopped) event finalizes the card
    void api.agent.stop(m.agentRunId)
    toast('Stopping the run...')
    return
  }
  const c = RUNNING.get(m.id)
  if (c) c.aborted = true
  m.status = 'stopped'
  m.steps.forEach((st) => { if (st.state === 'active' || st.state === 'pending') st.state = 'stopped' })
  RUNNING.delete(m.id)
  engine.running = false
  renderMessages()
  renderEngine()
  toast('Run stopped by user')
  schedulePersist()
}
