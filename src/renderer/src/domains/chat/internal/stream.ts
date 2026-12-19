/* chat: the streaming answer (throttled bubble render, chunk handling, Stop) */
import type { TextMsg, MsgStats } from './types'
import { state, renderSessions } from '../../workspace'
import { $$, $, api, toast, schedulePersist } from '../../../shell'
import { renderStreamingInto } from '../../../richRender'
import type { ChatChunk } from '../../../../../shared/contracts/types'
import { REASONING_MAX_CHARS } from './types'
import { truncate } from '../../../../../shared/truncate'
import { engine, renderEngine, markRequestResult } from '../../providers'
import { syncMessageArtifacts } from '../../canvas'
import { fillStatsLine, reasoningBlockEl, fillReasonSummary, renderMessages } from './messages'
import { updateSendState } from './composer'
import { setServerCtx } from './meter'
/* real streaming to Ollama */

export let activeStream: {
  requestId: string; sessionId: string; msg: TextMsg; t0: number; chunks: number
  /** row 14: reasoning phase state for the live bubble */
  reasonStart?: number
  reasonClosed?: boolean
  /** the moment the first content token arrived: the live tok/s is measured
      from here, not from the request start (the prompt reading is not
      generation; the same rule the providers and the agent loop use) */
  firstContentAt?: number
  /** row 23: the live per-answer stats estimate + the streaming render
      throttle (the bubble is re-rendered at most every STREAM_RENDER_MS) */
  live?: MsgStats
  lastRender?: number
} | null = null

/** row 23 (§2.2): re-renders the streaming bubble (closed fenced blocks as
    .codebox through the same block renderer, the open tail plain) and its
    live stats line, at most every 150 ms; only while the streamed session
    is the current one. */
const STREAM_RENDER_MS = 150
/** a throttled chunk is rendered by one trailing call, so a pause in the
    stream never leaves the bubble behind the text (review 1, F3) */
let streamRenderTrailing: ReturnType<typeof setTimeout> | null = null
function renderStreamingBubble(): void {
  const st = activeStream
  if (!st) return
  const now = performance.now()
  if (st.lastRender !== undefined && now - st.lastRender < STREAM_RENDER_MS) {
    if (!streamRenderTrailing) {
      streamRenderTrailing = setTimeout(() => {
        streamRenderTrailing = null
        if (activeStream === st) renderStreamingBubble()
      }, STREAM_RENDER_MS - (now - st.lastRender))
    }
    return
  }
  st.lastRender = now
  if (state.currentId !== st.sessionId) return
  const msgs = $$('#messages .msg')
  const lastMsg = msgs[msgs.length - 1]
  const container = lastMsg?.querySelector<HTMLElement>('.agent-text')
  if (!container || !document.body.contains(container)) return
  renderStreamingInto(container, st.msg.text)
  const statsEl = lastMsg.querySelector<HTMLElement>('.msg-stats')
  if (statsEl) fillStatsLine(statsEl, st.live ?? null, null)
}

export function setStopUi(visible: boolean): void {
  $('#btnStopStream').style.display = visible ? '' : 'none'
  updateSendState()
}

$('#btnStopStream').addEventListener('click', () => {
  if (activeStream) void api.engine.stop(activeStream.requestId)
})

api.engine.onChunk((chunk: ChatChunk) => {
  if (!activeStream || chunk.requestId !== activeStream.requestId) return
  const box = $('#messages')
  // the streamed message's bubble is the last one on screen only while its
  // session is the current one: after a switch away the last bubble belongs
  // to another session and must not receive this stream (review 1, F1)
  const onScreen = state.currentId === activeStream.sessionId
  const msgs = $$('#messages .msg')
  const lastMsg = onScreen ? msgs[msgs.length - 1] : undefined
  // row 14: reasoning arrives in its own field and gets its own collapsed
  // block above the answer; it is display-only, never part of the text. The
  // block is looked up in the live bubble on every chunk: a re-render (a
  // session switch away and back) replaces the bubble and its block.
  const liveBlock = (): HTMLDetailsElement | null =>
    lastMsg?.querySelector<HTMLDetailsElement>(':scope > details.summary-box') ?? null
  if (chunk.reasoning) {
    const st = activeStream
    if (st.reasonStart === undefined) st.reasonStart = performance.now()
    const raw = (st.msg.reasoning ?? '') + chunk.reasoning
    st.msg.reasoning = raw.length > REASONING_MAX_CHARS ? truncate(raw, REASONING_MAX_CHARS) : raw
    if (lastMsg && document.body.contains(lastMsg)) {
      const block = liveBlock()
      if (!block) {
        const el = reasoningBlockEl(st.msg, !st.msg.text) // open while only reasoning arrived
        const textEl = lastMsg.querySelector('.agent-text')
        if (textEl) lastMsg.insertBefore(el, textEl)
        else lastMsg.appendChild(el)
      } else {
        const body = block.querySelector('.reasoning-body')
        if (body) body.textContent = st.msg.reasoning ?? ''
      }
    }
  }
  if (chunk.content) {
    // row 14: the first content token closes the reasoning block and freezes
    // its duration (on the message, so a block rendered later shows it too)
    const st = activeStream
    if (!st.reasonClosed && st.msg.reasoning) {
      st.reasonClosed = true
      st.msg.reasoningMs = st.reasonStart !== undefined ? Math.round(performance.now() - st.reasonStart) : 0
      const block = liveBlock()
      if (block) {
        block.open = false
        const sum = block.querySelector('summary')
        if (sum) fillReasonSummary(sum, st.msg)
      }
    }
    activeStream.msg.text += chunk.content
    activeStream.chunks += 1
    if (!engine.ttftMs) {
      engine.ttftMs = performance.now() - activeStream.t0
    }
    // live tok/s estimate (the exact final value comes from stats on done):
    // the decode time starts at the first content token, so a slow prompt
    // reading does not drag the figure down
    if (activeStream.firstContentAt === undefined) activeStream.firstContentAt = performance.now()
    const decodeElapsed = (performance.now() - activeStream.firstContentAt) / 1000
    if (decodeElapsed > 0.4) engine.speed = activeStream.msg.text.length / 4 / decodeElapsed
    // row 23: the live per-answer estimate + the throttled streaming render
    // (closed fenced blocks as .codebox, the open tail plain, at most every
    // 150 ms); the scroll keeps its own 6-chunk cadence
    activeStream.live = {
      tokPerSec: decodeElapsed > 0.4 ? activeStream.msg.text.length / 4 / decodeElapsed : 0,
      tokens: Math.ceil(activeStream.msg.text.length / 4),
      ttftMs: engine.ttftMs,
    }
    renderStreamingBubble()
    if (activeStream.chunks % 6 === 0) box.scrollTop = box.scrollHeight
    renderEngine()
  }
  if (chunk.done) {
    const stream = activeStream
    const s = state.sessions.find((x) => x.id === activeStream!.sessionId)
    if (chunk.stats && chunk.stats.tokPerSec > 0) {
      engine.speed = chunk.stats.tokPerSec
      engine.ttftMs = chunk.stats.ttftMs
    }
    // row 23 (§2.1): the exact per-answer stats on the message (the live
    // estimate stands in for whatever the server did not report) and the
    // meter's server correction when the server reported prompt tokens
    if (stream) {
      const st = chunk.stats
      const promptTokens =
        st && typeof st.promptTokens === 'number' && Number.isFinite(st.promptTokens) && st.promptTokens >= 0
          ? st.promptTokens
          : undefined
      stream.msg.stats = {
        tokPerSec: st && st.tokPerSec > 0 ? st.tokPerSec : (stream.live?.tokPerSec ?? 0),
        tokens: st && st.evalCount > 0 ? st.evalCount : (stream.live?.tokens ?? 0),
        ttftMs: st && st.ttftMs > 0 ? st.ttftMs : (stream.live?.ttftMs ?? 0),
        ...(promptTokens !== undefined ? { promptTokens } : {}),
      }
      if (promptTokens !== undefined) setServerCtx({ sessionId: stream.sessionId, tokens: promptTokens })
    }
    engine.running = false
    // row 50 (owner addition 7): the real request result feeds the pill - a
    // stream that delivered text (or ended cleanly) marks the provider
    // online, an engine error marks it failed
    markRequestResult(engine.selectedProvider, !chunk.error || (stream?.msg.text.length ?? 0) > 0)
    activeStream = null
    setStopUi(false)
    // row 14: finalize the reasoning phase on the streamed message; a model
    // that returned only reasoning gets the plan §7 bubble text
    if (stream?.msg.reasoning) {
      if (stream.msg.reasoningMs === undefined) {
        stream.msg.reasoningMs = stream.reasonStart !== undefined ? Math.round(performance.now() - stream.reasonStart) : 0
      }
      // a stop or an engine error mid-reasoning is not "the model returned
      // only reasoning": the toast below says what happened (review 1, F2)
      if (!stream.msg.text.trim() && !chunk.stopped && !chunk.error) stream.msg.text = 'The model returned only reasoning.'
    }
    if (s) {
      // row 24: the finalized answer's artifact fences become session
      // versions before the bubble re-renders (the card shows them)
      if (stream) syncMessageArtifacts(s, stream.msg)
      // randam doar daca sesiunea stream-uita e cea curenta; altfel actualizam lista
      if (state.currentId === s.id) renderMessages()
      else renderSessions()
    }
    renderEngine()
    if (chunk.stopped) toast('Generation stopped by user')
    if (chunk.error) toast(`Local engine error: ${chunk.error}`, '!')
    schedulePersist()
  }
})
export function setActiveStream(v: typeof activeStream): void { activeStream = v }
