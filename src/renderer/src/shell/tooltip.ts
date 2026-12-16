/* shell: the app tooltip (row 56 part 7).
   Native `title` tooltips do not appear in this Electron build on Linux
   (Wayland), so every title-based hint was invisible. One small tooltip
   element, portalled to <body> (a modal's overflow never clips it), driven
   by the data-tip attribute: shown after a short hover, at once on keyboard
   focus, above the target and kept inside the window; Escape, blur, a click
   or a scroll hide it. An element that still carries a `title` (set by
   older code or at runtime) is moved to data-tip the first time it is
   hovered or focused, so the native tooltip never doubles the app one on
   the platforms where it does work. Styles: #appTip in index.html
   (existing variables only). */
import { placeTip, TIP_HOVER_DELAY_MS } from '../../../shared/uxBatch4a'

let tipEl: HTMLElement | null = null
let target: TipTarget | null = null
let timer: ReturnType<typeof setTimeout> | null = null

function tipLayer(): HTMLElement {
  if (!tipEl || !tipEl.isConnected) {
    tipEl = document.createElement('div')
    tipEl.id = 'appTip'
    tipEl.setAttribute('role', 'tooltip')
    tipEl.hidden = true
    document.body.appendChild(tipEl)
  }
  return tipEl
}

/** The tip text of an element; a `title` is moved to data-tip first (the
    accessible name stays: an element with no label and no text of its own
    gets the text as its aria-label). */
/** A tip target: an html element, or an svg mark (row 64: the chart
    bars, points and slices carry data-tip; both have dataset). */
type TipTarget = HTMLElement | SVGElement

function tipText(el: TipTarget): string {
  const title = el.getAttribute('title')
  if (title !== null) {
    el.removeAttribute('title')
    if (title.trim()) {
      el.dataset.tip = title
      if (!el.hasAttribute('aria-label') && !(el.textContent ?? '').trim()) el.setAttribute('aria-label', title)
    }
  }
  return (el.dataset.tip ?? '').trim()
}

function findTarget(node: EventTarget | null): TipTarget | null {
  if (!(node instanceof Element)) return null
  const el = node.closest('[data-tip],[title]')
  return (el instanceof HTMLElement || el instanceof SVGElement) && el !== document.documentElement && el !== document.body ? el : null
}

function clearTimer(): void {
  if (timer !== null) clearTimeout(timer)
  timer = null
}

export function hideTip(): void {
  clearTimer()
  target = null
  if (tipEl) tipEl.hidden = true
}

function showTip(el: TipTarget): void {
  clearTimer()
  if (!el.isConnected) { hideTip(); return }
  const text = tipText(el)
  if (!text) { hideTip(); return }
  const tip = tipLayer()
  tip.textContent = text
  tip.hidden = false
  // measure at the top-left first, then place above the target
  tip.style.left = '0px'
  tip.style.top = '0px'
  const r = el.getBoundingClientRect()
  const t = tip.getBoundingClientRect()
  const pos = placeTip(
    { left: r.left, top: r.top, width: r.width, height: r.height },
    { width: t.width, height: t.height },
    { width: window.innerWidth, height: window.innerHeight },
  )
  tip.style.left = `${pos.left}px`
  tip.style.top = `${pos.top}px`
  tip.dataset.side = pos.above ? 'above' : 'below'
}

function schedule(el: TipTarget, delay: number): void {
  clearTimer()
  target = el
  if (delay <= 0) { showTip(el); return }
  timer = setTimeout(() => { if (target === el) showTip(el) }, delay)
}

let installed = false

/** Installs the document-level listeners once (main.ts at boot). */
export function initTooltips(): void {
  if (installed) return
  installed = true
  document.addEventListener('mouseover', (ev) => {
    const el = findTarget(ev.target)
    if (el === target) return
    hideTip()
    if (el) {
      // the title goes away at once, so the native tooltip never starts
      tipText(el)
      schedule(el, TIP_HOVER_DELAY_MS)
    }
  }, true)
  document.addEventListener('mouseout', (ev) => {
    if (!target) return
    const to = ev.relatedTarget
    if (to instanceof Node && target.contains(to)) return
    hideTip()
  }, true)
  document.addEventListener('focusin', (ev) => {
    const el = findTarget(ev.target)
    if (!el || el !== ev.target) return
    let keyboard = true
    try { keyboard = el.matches(':focus-visible') } catch { keyboard = true }
    if (keyboard) schedule(el, 0)
  }, true)
  document.addEventListener('focusout', (ev) => {
    if (target && ev.target === target) hideTip()
  }, true)
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && target) hideTip()
  }, true)
  document.addEventListener('mousedown', () => hideTip(), true)
  document.addEventListener('scroll', () => { if (target) hideTip() }, true)
  window.addEventListener('blur', () => hideTip())
}
