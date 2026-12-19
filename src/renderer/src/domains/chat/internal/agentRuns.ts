/* chat: real agent runs (start, the folded agentView events, the run message
   sync) */
import type { RunMsg, Msg } from './types'
import type { AgentEvent } from '../../../../../shared/contracts/agent'
import { cur, state, renderSessions, nid, explorerAfterRun, scmSyncSection, resetFolderCount, renderHeader } from '../../workspace'
import type { RunView } from '../../../agentView'
import { setDomUpdater, getView, createRunView, applyAgentEvent, dropView } from '../../../agentView'
import type { HistorySource } from '../../../../../shared/history'
import type { Session } from '../../workspace'
import { engine, renderEngine, markRequestResult } from '../../providers'
import { buildHistoryContext } from '../../../../../shared/history'
import { isTerminalAgentEvent, runIdsOfSession } from '../../../../../shared/runLifecycle'
import { flushPersist, api, schedulePersist, toast, on } from '../../../shell'
import { renderMessages, rerenderOneMessage, repaintRunAnswer } from './messages'
import { paceAnswer } from './reveal'
import { syncMessageArtifacts, openRunFileInCanvas } from '../../canvas'
import { setServerCtx, scheduleComposerMeter, historyWindow } from './meter'
import { updateSendState } from './composer'
import { autoCompactSession, coveredCount, activeSummary, stopManualCompaction } from './summary'
/* ---------------- real agent runs (M3) ---------------- */

const agentRuns = new Map<string, { sessionId: string; msg: RunMsg }>()
const pendingStarts = new Map<string, { msg: RunMsg; controller: AbortController; requestId: string }>()

export function hasPendingAgentStart(): boolean { return pendingStarts.has(cur()?.id ?? '') }

export function stopPendingAgentStart(): boolean {
  const pending = pendingStarts.get(cur()?.id ?? '')
  if (!pending) return false
  pending.controller.abort()
  void api.session.cancelCompact(pending.requestId).catch(() => undefined)
  return true
}



function finishPendingStart(s: Session, m: RunMsg): void {
  pendingStarts.delete(s.id)
  pendingAgentEvents = null
  m.status = 'stopped'
  // the card's own text, like a run's 'Stopped by user.' done summary; the
  // notes list is the user's steering lines (rendered 'You: ...')
  m.answer = 'Stopped by user before generation.'
  engine.running = false
  toast('Run stopped')
  if (state.currentId === s.id) renderMessages()
  else renderSessions()
  renderEngine()
  updateSendState()
  schedulePersist()
}

// events can overtake the agent:start invoke response; buffer them until the runId is known
let pendingAgentEvents: AgentEvent[] | null = null

/** Row 48 part 10: the current session's active agent run, if any - while it
    runs, the composer steers it instead of sending. */
export function activeAgentRun(): { runId: string; msg: RunMsg } | null {
  const s = cur()
  if (!s) return null
  for (const [runId, run] of agentRuns) {
    if (run.sessionId === s.id && run.msg.status === 'running') return { runId, msg: run.msg }
  }
  return null
}

/** Copies the folded agentView state into the persisted message, then renders it. */
function syncRunMsgFromView(m: RunMsg, view: RunView): void {
  m.steps = view.steps
  m.answer = view.answer
  m.kpis = view.kpis
  m.tables = view.tables
  m.artifacts = view.artifacts
  m.confirm = view.confirm
  // a user stop is a done with a stopped note (plan, section 4): surface it as the card note
  m.error = view.status === 'stopped' ? view.summary : view.error
  m.speed = view.speed
  m.tokens = view.tokens
  m.status = view.status === 'error' ? 'stopped' : view.status
  // owner 2026-12-17: the run's span (the stage times add up to it) and the
  // largest prompt the model read (the card's ctx figure)
  if (m.startedAt === undefined) m.startedAt = Date.now()
  if (m.status !== 'running' && m.endedAt === undefined) m.endedAt = Date.now()
  const promptTokens = m.wait?.promptTokens
  if (typeof promptTokens === 'number' && promptTokens > (m.ctxTokens ?? 0)) m.ctxTokens = promptTokens
  // row 10 (§4.4): the undo state; `undone` is NOT copied here - the message
  // owns it and undoRunChanges sets it after a successful undo
  m.canUndo = view.canUndo === true
  m.shellRan = view.shellRan === true
  // row 26 (§4.3): an MCP tool ran; the card notes undo does not cover MCP effects
  m.mcpRan = view.mcpRan === true
  // row 11 review: the web_search query lines (plan §7)
  m.searches = Array.isArray(view.searches) ? [...view.searches] : []
  // row 40 (doc follow-ups): the document digests, persisted like the artifacts
  m.docsRead = Array.isArray(view.docsRead) ? view.docsRead.map((d) => ({ ...d })) : []
  // row 48 part 8/9: the activity rows, the files-changed block, the
  // run-ending error flag, the raw failing reply and the confirm answer,
  // persisted with the session like the rest of the card state
  m.calls = Array.isArray(view.calls) ? view.calls.map((c) => ({ ...c })) : []
  m.filesChanged = Array.isArray(view.filesChanged) ? view.filesChanged.map((f) => ({ ...f })) : []
  m.endedWithError = view.endedWithError === true
  // row 87 item 9d: the step-limit run's answer is marked partial
  m.partial = view.partial === true
  m.rawError = view.rawError
  m.confirmAnswer = view.confirmAnswer
  // row 80: the phase line and the engine of a run the model left unanswered
  m.wait = view.wait ?? null
  m.engine = view.engine ?? null
}

// M4: the agentView reducer refreshes the DOM in real time through this updater:
// fold-then-render, keyed by runId, so duplicated/out-of-order events stay safe.
// Row 62: the loop emits a buffered reply as 80-char token chunks right before
// done; a large answer is thousands of chunks, and a full message-list render
// per chunk froze the renderer (V39's 600 KB artifact answer). Token renders
// are throttled to one per 120 ms with a trailing render for the last chunk -
// the single-shot streaming path used the same cadence (row 23). Every other
// event (steps, tool calls, confirmations, done, error) renders at once.
function renderRunNow(runId: string): void {
  const run = agentRuns.get(runId)
  if (!run) return
  const s = state.sessions.find((x) => x.id === run.sessionId)
  if (!s) return
  const view = getView(runId)
  if (view) syncRunMsgFromView(run.msg, view)
  // owner 2026-12-17: only the run's own message, so the html previews of
  // the other messages are not reloaded on every token
  if (state.currentId === s.id) { if (!rerenderOneMessage(run.msg)) renderMessages() }
  else renderSessions()
}
let lastTokenRenderAt = 0
let tokenTrailing: ReturnType<typeof setTimeout> | null = null
setDomUpdater((runId: string, ev?: { kind?: string }) => {
  // owner 2026-12-19: the answer of the run on screen flows in (reveal.ts):
  // new text is folded at once and revealed over the next frames, repainting
  // only the answer element; the first token (no answer element yet) and
  // every other event still re-render the whole card
  if (ev?.kind === 'token' || ev?.kind === 'answer_replace') {
    const run = agentRuns.get(runId)
    const view = getView(runId)
    if (run && view && state.currentId === run.sessionId) {
      syncRunMsgFromView(run.msg, view)
      const msg = run.msg
      paceAnswer(runId, msg, () => { if (!repaintRunAnswer(msg)) renderRunNow(runId) })
      return
    }
  }
  if (ev?.kind === 'token') {
    const now = performance.now()
    if (now - lastTokenRenderAt < 120) {
      if (tokenTrailing) clearTimeout(tokenTrailing)
      tokenTrailing = setTimeout(() => {
        tokenTrailing = null
        lastTokenRenderAt = performance.now()
        renderRunNow(runId)
      }, 120)
      return
    }
    lastTokenRenderAt = now
  } else if (tokenTrailing) {
    // a non-token event renders at once; the trailing timer is superseded
    clearTimeout(tokenTrailing)
    tokenTrailing = null
  }
  renderRunNow(runId)
})

/** row 08 (plan 1.1): the persisted message shapes, reduced to what the loop
    may see. A run card contributes its answer (and the files-written line,
    built by buildHistory); steps, tables, KPIs and observations never do. */
export function toHistorySource(m: Msg): HistorySource {
  if (m.kind === 'text') return { kind: 'text', role: m.role, text: m.text, ...(m.noModel ? { noModel: true } : {}) }
  if (m.kind === 'run') {
    return {
      kind: 'run',
      userInstructions: m.userInstructions,
      workingContext: m.workingContext,
      status: m.status,
      answer: m.answer,
      error: m.error ?? null,
      artifacts: (m.artifacts ?? []).map((a) => ({ path: a.path })),
      // row 40 (doc follow-ups): the run's document digests feed the history
      docsRead: (m.docsRead ?? []).map((d) => ({ path: d.path, digest: d.digest })),
    }
  }
  return { kind: 'result' }
}

/**
 * Agent run for messages with file context (attached files or active work folder),
 * per the owner's M3 adjustment. Row 48 part 1: every run gets the union of all
 * tools and the model chooses - there is no mode subset any more; the
 * permission mode (Ask / Auto-accept / Bypass) is the only gate.
 */
export async function startAgentRun(s: Session, text: string, upTo: number, images: string[] = []): Promise<void> {
  // row 08 (plan 1.2): the prior turns of the session, BEFORE the current user
  // message (send() pushed it already); the run card of this run is not in the
  // list yet. The loop re-validates everything through sanitizeHistory.
  let srcIdx = -1
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const x = s.messages[i]
    if (x.kind === 'text' && x.role === 'user') { srcIdx = i; break }
  }
  const histEnd = srcIdx < 0 ? s.messages.length : srcIdx
  const m: RunMsg = {
    id: nid('run'),
    role: 'agent', kind: 'run',
    title: text.length > 60 ? text.slice(0, 60) + '...' : text,
    status: 'running',
    steps: [],
    notes: [],
    tokens: 0,
    speed: 0,
    agentRunId: null,
    answer: '',
    error: null,
    confirm: null,
    // row 48 part 4: the Retry button of an interrupted/inactive card
    // resends this exact request
    retryText: text,
  }
  const pending = { msg: m, controller: new AbortController(), requestId: nid('compact') }
  pendingStarts.set(s.id, pending)
  s.messages.push(m)
  engine.running = true
  engine.ttftMs = 0
  // row 23: a new run invalidates the previous turn's server count
  setServerCtx(null)
  renderMessages()
  renderEngine()
  updateSendState()
  pendingAgentEvents = []
  // row 29 (plan 2.6 item 7): the automatic session-summary check runs before
  // the history is built; the run card above is already on screen, so the run
  // reads as started without an await gap. A skip or a failure starts it as today.
  await autoCompactSession(s, upTo, { requestId: pending.requestId, signal: pending.controller.signal })
  if (pending.controller.signal.aborted) { finishPendingStart(s, m); return }
  // row 29 (plan 2.6 item 2): the messages the session summary covers are not
  // sent again; the history caps apply only to what follows coveredCount
  const covered = coveredCount(s)
  // row 58 part 1: caps scaled with the window, artifact bodies as reference
  // lines; the artifacts the user is iterating on travel in full in their
  // own field, re-validated in main with the block's own cap
  const hc = buildHistoryContext(s.messages.slice(0, histEnd).map(toHistorySource), { contextWindow: historyWindow(), coveredCount: covered })
  const history = hc.history
  const summary = activeSummary(s)
  // row 14: the loop reads the session's reasoning from the persisted store,
  // so the choice must be on disk before agent:start (like the work folder);
  // a flush failure is best-effort, the debounced persist retries it
  void flushPersist()
    .catch(() => undefined)
    .then(() => pending.controller.signal.aborted ? null : api.agent.start({ sessionId: s.id, prompt: text, filePaths: s.files, history, ...(hc.artifacts.length > 0 ? { artifacts: hc.artifacts } : {}), ...(summary ? { summary: summary.text } : {}), ...(images.length > 0 ? { images } : {}) }))
    .then((runId) => {
      if (runId === null) { finishPendingStart(s, m); return }
      pendingStarts.delete(s.id)
      m.agentRunId = runId
      agentRuns.set(runId, { sessionId: s.id, msg: m })
      // row 55 (audit zone 4, F2): the session was deleted while the start
      // was in flight; its run stops at once (the done that follows resets
      // the engine through the gone-session branch of handleAgentEvent)
      if (pending.controller.signal.aborted || !state.sessions.some((x) => x.id === s.id)) void api.agent.stop(runId)
      // row 48 part 10: the composer turns Steer/Stop AT REGISTRATION, not
      // only when the first event arrives - a run that only streams an answer
      // emits no events until the end, and the old call site (before
      // agentRuns.set) never saw the run, leaving the composer idle-looking
      // for the whole stream
      updateSendState()
      createRunView(runId)
      const buffered = pendingAgentEvents ?? []
      pendingAgentEvents = null
      buffered.forEach((ev) => handleAgentEvent(ev))
      schedulePersist()
    })
    .catch((err: unknown) => {
      pendingStarts.delete(s.id)
      pendingAgentEvents = null
      m.status = 'stopped'
      m.error = `Could not start the agent run: ${err instanceof Error ? err.message : String(err)}`
      engine.running = false
      renderMessages()
      renderEngine()
      updateSendState()
    })
}

api.agent.onEvent((ev: AgentEvent) => {
  if (pendingAgentEvents && !agentRuns.has(ev.runId)) {
    pendingAgentEvents.push(ev)
    return
  }
  handleAgentEvent(ev)
})

function handleAgentEvent(ev: AgentEvent): void {
  const run = agentRuns.get(ev.runId)
  if (!run) return
  const s = state.sessions.find((x) => x.id === run.sessionId)
  if (!s) {
    // row 55 (audit zone 4, F2): the run's session was deleted. Its terminal
    // event still ends the run here: the engine stops counting as running
    // (Send works again), the map entry and the folded view are released.
    if (isTerminalAgentEvent(ev)) {
      engine.running = false
      agentRuns.delete(ev.runId)
      dropView(ev.runId)
      renderEngine()
      updateSendState()
    }
    return
  }
  // M4: the reducer in agentView.ts folds the event (idempotently, keyed by
  // runId) and refreshes the DOM through the registered updater above.
  applyAgentEvent(ev.runId, ev)
  switch (ev.kind) {
    case 'done': {
      if (ev.workingContext) run.msg.workingContext = ev.workingContext
      const wasStopped = ev.summary.startsWith('Stopped')
      if (ev.stats.tokPerSec > 0) engine.speed = ev.stats.tokPerSec
      // row 62: every send goes through the agent now, so the footer's TTFT
      // reads the loop's own measurement (the providers report the first
      // token's latency and the run carries it in the done stats) instead of
      // the single-shot stream's, which no longer runs
      if (ev.stats.ttftMs > 0) engine.ttftMs = ev.stats.ttftMs
      // row 23: the agent's last model call may report prompt tokens too;
      // the meter shows the real value while the draft stays empty
      if (!ev.endedWithError && !wasStopped && typeof ev.stats.promptTokens === 'number' && Number.isFinite(ev.stats.promptTokens) && ev.stats.promptTokens >= 0) {
        setServerCtx({ sessionId: s.id, tokens: ev.stats.promptTokens }, s)
        // row 62: the meter must show the server correction when it arrives -
        // the draft debounce alone fires on its own clock, and a slow turn
        // would leave the ring on the estimate until the next keystroke
        scheduleComposerMeter()
      }
      engine.running = false
      // row 62: every send goes through the agent now, so a finalized answer
      // registers its artifact fences into the session here; the single-shot
      // stream's done handler used to do it for text messages (row 24). The
      // view was folded above and the updater synced run.msg.answer already.
      // owner 2026-12-19: in a folder-less chat the answer that draws
      // something or makes a canvas file (an artifact fence, an ordinary
      // html block) opens the canvas on its last such block, while the
      // session is the one on screen; a project session keeps its Explorer
      if (run.msg.answer && /```(artifact|html)/i.test(run.msg.answer)) {
        const autoOpenCanvas = state.currentId === s.id && !s.workFolder
        syncMessageArtifacts(s, { id: run.msg.id, text: run.msg.answer }, { autoOpenCanvas })
        // the registration changed the artifact state the card's version
        // label reads (v{n}/{total}): re-render so the card shows it at once
        if (state.currentId === s.id) renderMessages()
      }
      // owner 2026-12-19: a folder-less chat's run that wrote files and drew
      // nothing opens its last written file in the canvas (quietly: a file
      // the canvas cannot show just stays in Files changed)
      const hasCanvasBlock = !!run.msg.answer && /```(artifact|html)/i.test(run.msg.answer)
      const written = (getView(ev.runId)?.filesChanged ?? run.msg.filesChanged ?? []).filter((f) => f.tag !== 'deleted' && f.tag !== 'moved')
      if (!hasCanvasBlock && written.length > 0 && state.currentId === s.id && !s.workFolder) {
        void openRunFileInCanvas(s.id, ev.runId, written[written.length - 1].path, { quiet: true })
      }
      // row 50 (owner addition 7): a finished run = the model answered
      markRequestResult(engine.selectedProvider, true)
      agentRuns.delete(ev.runId)
      dropView(ev.runId)
      if (wasStopped) toast('Run stopped')
      else toast('Task finished')
      // row 43: auto-refresh the explorer after a run that changed files
      // (the checkpoint manifest says which); the module no-ops when the
      // run changed nothing tracked or belongs to another session
      if (s.workFolder) { void explorerAfterRun(s.id, ev.runId, s.workFolder); void scmSyncSection() }
      // row 50 (owner addition 5): the run may have added or removed files
      resetFolderCount()
      if (state.currentId === s.id) renderHeader()
      break
    }
    case 'error':
      // fatal:false errors are recoverable observations (plan, section 4): the
      // run continues, so only a fatal error finalizes the card here
      if (ev.fatal) {
        engine.running = false
        markRequestResult(engine.selectedProvider, false)
        agentRuns.delete(ev.runId)
        dropView(ev.runId)
        if (s.workFolder) { void explorerAfterRun(s.id, ev.runId, s.workFolder); void scmSyncSection() }
        toast(ev.message, '!')
      }
      // owner 2026-12-18: a recoverable tool error (an edit that found no
      // match, a command that exited non-zero) no longer pops a corner toast;
      // the run goes on and the step already shows the failure
      break
    default:
      break
  }
  renderEngine()
  updateSendState()
  // owner 2026-12-19: the live answer stream is provisional; a token or an
  // answer_replace event renders the card but does not reset the persist
  // debounce, so a run that answers quickly still lands its 'running' state
  // on disk (the message-history check waits for exactly that state)
  if (ev.kind !== 'token' && ev.kind !== 'answer_replace') schedulePersist()
}

/* row 55 (audit zone 4, F2): deleting a session stops its agent runs, the
   way deleteSession already stops its background processes; the stop's done
   event lands in the gone-session branch of handleAgentEvent. */
on('session:deleted', ({ id }) => {
  for (const runId of runIdsOfSession(agentRuns, id)) void api.agent.stop(runId)
  const pending = pendingStarts.get(id)
  if (pending) {
    pending.controller.abort()
    void api.session.cancelCompact(pending.requestId).catch(() => undefined)
  }
  stopManualCompaction(id)
})
