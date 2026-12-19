/* chat: the paced reveal of a streaming run answer (owner 2026-12-19).
   The model's tokens arrive in bursts and the card used to repaint the
   whole message at most every 120 ms, so the answer jumped forward in
   30-40 character steps. The answer now shows a little behind the model and
   catches up a few characters per tick (~60 Hz): the backlog drains in
   about REVEAL_DRAIN_MS, so the text flows at the model's own pace without
   lagging behind it. Only the answer element repaints, at most every
   PAINT_MIN_MS, and never faster than four times its last paint cost (a huge
   artifact answer slows the paints down instead of freezing the window).
   A finished run always shows its whole answer (runCard reads the full
   text once the status leaves 'running'). Renderer-only state, never
   persisted. */

/** how long the backlog takes to drain: small enough that the reveal never
    trails the model visibly, large enough to spread a burst over frames */
export const REVEAL_DRAIN_MS = 260
/** the shortest gap between two paints of the answer (about 30 fps) */
export const PAINT_MIN_MS = 33

const revealed = new WeakMap<object, number>()

/** A cut never splits a UTF-16 surrogate pair (an emoji would show as a
    replacement glyph for one frame). */
function safeCut(text: string, n: number): number {
  if (n <= 0 || n >= text.length) return Math.max(0, Math.min(n, text.length))
  const c = text.charCodeAt(n - 1)
  return c >= 0xd800 && c <= 0xdbff ? n - 1 : n
}

/** The part of a streaming answer that is on screen; the whole answer when
    the reveal has caught up or never started. */
export function revealedAnswer(m: { answer?: string }): string {
  const a = m.answer ?? ''
  const n = revealed.get(m)
  if (n === undefined || n >= a.length) return a
  return a.slice(0, safeCut(a, n))
}

/** One reveal step: how many characters show after `dtMs`, given how many
    show now and how many arrived. Pure; exported for the tests. */
export function nextRevealLength(shown: number, target: number, dtMs: number): number {
  if (shown >= target) return target
  const backlog = target - shown
  const step = Math.max(1, Math.ceil((backlog * Math.max(0, dtMs)) / REVEAL_DRAIN_MS))
  return Math.min(target, shown + step)
}

interface Pacer {
  msg: { answer?: string; status: string }
  paint: () => void
  lastFrame: number
  lastPaint: number
  paintCost: number
}

const pacers = new Map<string, Pacer>()
/** the reveal's clock: a ~60 Hz timer, not requestAnimationFrame - a hidden
    or covered window gets no animation frames, and the answer must keep
    flowing there (the paint lands when the window shows again) */
const TICK_MS = 16
let timerId: ReturnType<typeof setTimeout> | null = null

function tick(): void {
  timerId = null
  const now = performance.now()
  for (const [key, p] of pacers) {
    const m = p.msg
    if (m.status !== 'running') { pacers.delete(key); continue }
    const target = (m.answer ?? '').length
    const shown = Math.min(revealed.get(m) ?? 0, target)
    const dt = Math.min(100, now - p.lastFrame)
    p.lastFrame = now
    const next = nextRevealLength(shown, target, dt)
    revealed.set(m, next)
    const caughtUp = next >= target
    if (next !== shown && (caughtUp || now - p.lastPaint >= Math.max(PAINT_MIN_MS, p.paintCost * 4))) {
      const t0 = performance.now()
      p.paint()
      p.paintCost = performance.now() - t0
      p.lastPaint = now
    }
    if (caughtUp && next === shown) pacers.delete(key)
  }
  if (pacers.size > 0) timerId = setTimeout(tick, TICK_MS)
}

/** New text arrived for a streaming answer: the pacer reveals it over the
    next frames through `paint` (which repaints the answer element). The
    first call for a message starts its reveal from what is already on
    screen (nothing, for a fresh answer). */
export function paceAnswer(key: string, msg: { answer?: string; status: string }, paint: () => void): void {
  if (!revealed.has(msg)) revealed.set(msg, 0)
  // an answer_replace may have shortened the text under the reveal
  const len = (msg.answer ?? '').length
  if ((revealed.get(msg) ?? 0) > len) revealed.set(msg, len)
  const p = pacers.get(key)
  if (p) { p.msg = msg; p.paint = paint }
  else {
    const now = performance.now()
    pacers.set(key, { msg, paint, lastFrame: now, lastPaint: 0, paintCost: 0 })
  }
  if (timerId === null) timerId = setTimeout(tick, TICK_MS)
}
