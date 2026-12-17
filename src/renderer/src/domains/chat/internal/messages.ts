/* chat: the timeline (message push, the bubbles, reasoning block, stats
   line, the empty and offline states) */
import type { TextMsg, Msg, MsgStats } from './types'
import { $, LOGO_SVG, on } from '../../../shell'
import { renderStreamingInto, renderRichInto } from '../../../richRender'
import { connectActionsRow, engine } from '../../providers'
import { cur, maybeExtractCurrent, state } from '../../workspace'
import { activeStream } from './stream'
import { renderRun, syncRunMetaVram } from './runCard'
import { renderResult } from './results'
import { closeSlashMenu } from './slash'
import { syncThinkUI } from './reasoning'
import { engineOffCard } from './engineStates'
import { activeSummary, summaryMarkerEl } from './summary'
/** Builds the collapsed <details> reasoning block (plan §3, decision 6). The
 *  summary is "Thinking" plus the frozen duration in .mono once known; the
 *  body holds the reasoning text via textContent only: never any HTML from
 *  the model, never rich rendering. */
export function reasoningBlockEl(m: TextMsg, open: boolean): HTMLDetailsElement {
  const det = document.createElement('details')
  det.className = 'summary-box'
  if (open) det.open = true
  const sum = document.createElement('summary')
  fillReasonSummary(sum, m)
  det.appendChild(sum)
  const body = document.createElement('div')
  body.className = 'reasoning-body'
  body.textContent = m.reasoning ?? ''
  det.appendChild(body)
  return det
}

export function fillReasonSummary(sum: HTMLElement, m: TextMsg): void {
  sum.textContent = ''
  sum.appendChild(document.createTextNode('Thinking'))
  if (m.reasoningMs !== undefined) {
    sum.appendChild(document.createTextNode(' · '))
    const dur = document.createElement('span')
    dur.className = 'mono'
    dur.textContent = `${(m.reasoningMs / 1000).toFixed(1)} s`
    sum.appendChild(dur)
  }
}

function renderMessage(m: Msg): HTMLElement {
  const div = document.createElement('div')
  div.className = 'msg ' + (m.role === 'user' ? 'user' : 'agent')
  if (m.role === 'user') {
    const b = document.createElement('div')
    b.className = 'bubble-user'
    b.textContent = m.text
    div.appendChild(b)
    // row 48 part 7: the image thumbnails of the message (kept with the
    // session); a click enlarges them in the preview modal. Thumbnails are
    // data: URLs, within the unchanged CSP (img-src 'self' data:)
    if (Array.isArray(m.images) && m.images.length > 0) {
      const imgs = document.createElement('div')
      imgs.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;'
      for (const thumb of m.images) {
        if (typeof thumb !== 'string' || !thumb.startsWith('data:image/')) continue
        const img = document.createElement('img')
        img.src = thumb
        img.alt = 'Attached image'
        img.style.cssText = 'max-width:120px;max-height:120px;border-radius:6px;cursor:zoom-in;border:1px solid var(--surface-3);'
        img.addEventListener('click', () => {
          $('#previewTitle').textContent = 'Image'
          const box = $('#previewContent')
          box.innerHTML = ''
          const big = document.createElement('img')
          big.className = 'preview-img'
          big.src = thumb
          big.alt = 'Attached image, enlarged'
          box.appendChild(big)
          $('#previewModal').classList.add('open')
        })
        imgs.appendChild(img)
      }
      div.appendChild(imgs)
    }
    return div
  }
  if (m.kind === 'text') {
    // row 23 (§2.2): the final agent answer ALWAYS goes through the rich
    // renderer (inline code, bold and links render even without a fenced
    // block); the message still streaming gets the streaming render instead
    // (closed fenced blocks as .codebox, the open tail plain), so a
    // re-render mid-stream (session switch, run events) keeps the structure
    // the chunk handler writes into
    div.innerHTML = `<div class="agent-mark">${LOGO_SVG}<span>purr</span></div><div class="agent-text"></div>`
    const textEl = div.querySelector('.agent-text') as HTMLElement
    if (activeStream?.msg === m) renderStreamingInto(textEl, m.text)
    else renderRichInto(textEl, m.text)
    // row 23 (§2.1): the per-answer stats line under the bubble
    const stats = statsLineEl()
    div.appendChild(stats)
    fillStatsLine(stats, activeStream?.msg === m ? activeStream.live ?? null : null, m.stats ?? null)
    if (m.reasoning) {
      // row 14: the reasoning block sits above the answer, collapsed by
      // default once the answer exists
      // (the message still streaming with no answer yet stays open when the
      // list re-renders mid-stream, e.g. a session switch away and back)
      const block = reasoningBlockEl(m, activeStream?.msg === m && !m.text)
      div.insertBefore(block, textEl)
    }
    // row 49 part 2: the failed send's message carries the two connect
    // actions under it
    if (m.noModel) {
      // row 57 part 3: the same two actions as the picker and the empty chat
      const actions = connectActionsRow({ roles: { cloud: 'msg-add-connection', local: 'msg-setup-engine' } })
      actions.style.padding = '2px 0 0'
      div.appendChild(actions)
    }
    return div
  }
  if (m.kind === 'run') {
    div.className = 'msg'
    div.appendChild(renderRun(m))
    return div
  }
  if (m.kind === 'result') {
    div.className = 'msg'
    div.appendChild(renderResult(m))
    return div
  }
  return div
}

/* ---------------- messages ---------------- */

export function pushMessage(msg: Msg): Msg {
  const s = cur()
  s.messages.push(msg)
  // row 42 part 20: the every-6-new-messages trigger of the current session
  // (the same counted-message rule main's extraction applies)
  if (msg.kind === 'text' && (msg.role === 'user' || msg.role === 'agent')) maybeExtractCurrent()
  return msg
}

/** Row 50 (owner addition 1): the empty chat while no model answers. */
function offlineEmptyState(): HTMLElement {
  const hint = document.createElement('div')
  hint.className = 'msg'
  hint.setAttribute('data-role', 'offline-empty')
  hint.innerHTML = `<div class="agent-mark">${LOGO_SVG}<span>purr</span></div>
    <div class="agent-text"><p><b>No model is connected yet.</b></p>
    <p>Run a model on this computer, or connect an external AI service with its API key. Your chats and files stay here either way.</p></div>`
  // row 57 part 3: one wording everywhere ('Connect a cloud API', 'Set up a
  // local model'), the same order as the picker; the local action keeps the
  // .primary look it had here
  const actions = connectActionsRow({ roles: { cloud: 'empty-connect-api', local: 'empty-start-local' }, primary: 'local' })
  actions.style.marginTop = '12px'
  hint.appendChild(actions)
  return hint
}

/** Row 57 part 2: the one harmless example the link puts in the composer. */
export const EXAMPLE_PROMPT = 'In three short bullet points, what can you help me with in this app?'

/** Row 57 part 2 (owner decision 2026-12-16): the small 'Try an example
    prompt' link of a fresh profile's empty chat. A click fills the composer
    with EXAMPLE_PROMPT and focuses it; nothing is sent. Frozen classes only
    (.msg, .agent-text and its link style). */
function tryExampleLink(): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'msg'
  wrap.setAttribute('data-role', 'try-example')
  const text = document.createElement('div')
  text.className = 'agent-text'
  const p = document.createElement('p')
  const a = document.createElement('a')
  a.setAttribute('data-role', 'try-example-link')
  a.setAttribute('role', 'button')
  a.tabIndex = 0
  a.textContent = 'Try an example prompt'
  const fill = (): void => {
    const input = $<HTMLTextAreaElement>('#composerInput')
    input.value = EXAMPLE_PROMPT
    // the composer's own input listener updates Send, the height and the meter
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.focus()
  }
  a.addEventListener('click', (ev) => { ev.preventDefault(); fill() })
  a.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); fill() } })
  p.appendChild(a)
  text.appendChild(p)
  wrap.appendChild(text)
  return wrap
}

// the shown session changes: the slash menu never follows it (row 45 part 9)
on('session:leaving', () => { closeSlashMenu() })
// the probe flipped the engine's online state: an empty current session
// re-renders (Row 44 review F1: the offline notice must not stick)
on('engine:online-changed', () => {
  const s = cur()
  if (s && !s.messages.length) renderMessages()
})
// row 14: the thinking controls follow every footer re-render
on('engine:rendered', () => { syncThinkUI(); syncRunMetaVram() })

export function renderMessages(): void {
  const box = $('#messages')
  box.innerHTML = ''
  const s = cur()
  if (!s.messages.length) {
    // row 44 part 2 (owner request 2026-12-15): an empty session shows no
    // message at all - the old greeting named suggestions that row 42 part 5
    // removed. Only when the engine is offline a one-line notice stays, with
    // no demo-data or suggestions wording.
    // row 50 (owner addition 1): offline, the empty chat offers the two
    // ways to get a model right there - start/install one on this computer
    // (the setup wizard, which also starts an engine it finds installed) or
    // connect an external API (Settings > Connections, the add wizard)
    // row 83: the engine purr manages is off: its card (Start, or a model
    // that is ready now) instead of the plain offline notice
    const offCard = engineOffCard()
    if (offCard) box.appendChild(offCard)
    else if (!engine.online) box.appendChild(offlineEmptyState())
    // row 57 part 2: a fresh profile (its one session, still empty) offers
    // the optional example link; it fills the composer, never sends
    if (state.sessions.length === 1) box.appendChild(tryExampleLink())
  }
  const summary = activeSummary(s)
  s.messages.forEach((m, i) => {
    box.appendChild(renderMessage(m))
    // row 29 (plan 2.6 item 8): the marker sits after message coveredCount - 1
    if (summary && i === summary.coveredCount - 1) box.appendChild(summaryMarkerEl(summary, s))
  })
  // row 83: a chat with messages shows the off card after them
  if (s.messages.length) {
    const offCard = engineOffCard()
    if (offCard) box.appendChild(offCard)
  }
  box.scrollTop = box.scrollHeight
}

/** row 23 (§2.1): the per-answer .mono stats line under an agent text
    bubble: `42 tok/s · 318 tokens · 0.4 s to first token`. Live while
    streaming (the wallclock estimate), exact at the end (the server stats);
    hidden until there is something to show. */
export function fillStatsLine(el: HTMLElement, live: MsgStats | null, final: MsgStats | null): void {
  const st = final ?? live
  if (!st || (st.tokens <= 0 && st.ttftMs <= 0 && st.tokPerSec <= 0)) {
    el.style.display = 'none'
    el.textContent = ''
    return
  }
  el.style.display = ''
  const tps = st.tokPerSec >= 10 ? st.tokPerSec.toFixed(0) : st.tokPerSec.toFixed(1)
  const bits = [`${tps} tok/s`, `${st.tokens} tokens`]
  if (st.ttftMs > 0) bits.push(`${(st.ttftMs / 1000).toFixed(1)} s to first token`)
  el.textContent = bits.join(' · ')
}

/** The stats line element of one agent text bubble (shared by renderMessage
    and the streaming re-render). */
function statsLineEl(): HTMLElement {
  const el = document.createElement('div')
  el.className = 'msg-stats mono'
  el.style.color = 'var(--text-3)'
  el.style.fontSize = '10px'
  el.style.marginTop = '4px'
  return el
}
