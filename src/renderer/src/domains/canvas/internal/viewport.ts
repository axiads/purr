/* canvas: the fill of the right panel and Expand. Row 58 part 3: the
   viewport presets (Fit / Mobile / Tablet / Desktop, row 34 A3) are gone;
   the preview always fits the canvas panel width */
import { $, applyExpandedGeometry, positionDragHandle } from '../../../shell'
import { canvasViewOpen } from './view'
/* ---------------- row 34 (A): canvas fill, expand ---------------- */

/** A2: Expand lifts the canvas section out of the panel into a fixed view
    covering the chat column and the right panel (the sidebar stays); the same
    toolbar remains, the button becomes Collapse and Esc leaves. Row 58 part 3
    (owner 2026-12-16): no viewport presets any more - the preview iframe
    always fills the body (the old Fit); a narrow look is still possible by
    dragging the panel. The preset was never persisted (module state only),
    so nothing stored needs a migration. All renderer-only view state, like
    the canvas itself; the frozen visual language forbids new classes, so the
    states are inline styles on the existing elements. */
export let canvasExpanded = false

/** A1: the canvas view fills the panel - the section is a flex column at the
    panel's full height, the toolbar keeps its place and #canvasBody takes the
    remaining height (the iframe and the code view fill it, A3/A5). */
export function applyCanvasFill(): void {
  const sec = $('#canvasSection')
  const body = $('#canvasBody')
  if (!sec || !body) return
  if (canvasViewOpen) {
    sec.style.display = 'flex'
    sec.style.flexDirection = 'column'
    sec.style.height = '100%'
    sec.style.overflow = 'hidden'
    body.style.display = 'flex'
    body.style.flexDirection = 'column'
    body.style.flex = '1'
    body.style.minHeight = '0'
    body.style.position = 'relative'
    body.style.overflow = 'hidden'
  } else {
    // setRightView already hid the section; reset the inline fill styles
    sec.style.flexDirection = ''
    sec.style.height = ''
    sec.style.overflow = ''
    body.style.display = ''
    body.style.flexDirection = ''
    body.style.flex = ''
    body.style.minHeight = ''
    body.style.position = ''
    body.style.overflow = ''
  }
}

/** Row 58 part 3: the preview iframe always fills the canvas body (the
    old Fit): 100% wide and high, never scaled. Called wherever the body
    can change size (panel drag, expand, a new frame), so a frame left with
    a size from elsewhere is reset too. */
export function applyCanvasViewport(): void {
  const body = $('#canvasBody')
  if (!body) return
  const frame = body.querySelector('iframe')
  if (!frame) return
  frame.style.width = '100%'
  frame.style.height = '100%'
  frame.style.transform = ''
  frame.style.transformOrigin = ''
}

/** A2: expand/collapse. Expanded, the section is fixed from the chat
    column's left edge to the window's right, under the 48px top bar; the
    same toolbar stays and the preview refills the wider body. Collapsing
    restores the panel-internal fill. */
export function setCanvasExpanded(on: boolean): void {
  const sec = $('#canvasSection')
  const btn = $<HTMLButtonElement>('#canvasExpandBtn')
  if (!sec || !btn) return
  canvasExpanded = on
  applyExpandedGeometry(sec, on, '100%')
  btn.setAttribute('aria-label', on ? 'Collapse canvas' : 'Expand canvas')
  btn.setAttribute('title', on ? 'Collapse canvas (Esc)' : 'Expand canvas')
  const icoExpand = $('#icoCanvasExpand')
  const icoCollapse = $('#icoCanvasCollapse')
  if (icoExpand) icoExpand.style.display = on ? 'none' : ''
  if (icoCollapse) icoCollapse.style.display = on ? '' : 'none'
  positionDragHandle()
  applyCanvasViewport()
}

$('#canvasExpandBtn').addEventListener('click', () => {
  if (!canvasViewOpen) return
  setCanvasExpanded(!canvasExpanded)
})

/** Esc leaves the expanded canvas first; true when it did (the composition
    root's Escape handler then stops there). */
export function leaveExpandedCanvas(): boolean {
  if (canvasExpanded && canvasViewOpen) {
    setCanvasExpanded(false)
    return true
  }
  return false
}
