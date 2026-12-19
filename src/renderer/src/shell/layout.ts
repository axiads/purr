/* shell: theme, panel toggles, the right panel drag handle, window controls,
   the expanded-section geometry */
import { $, api, toast } from './dom'
import { layoutHooks } from './hooks'
import { settings, setSettings } from './settings'
import { emit } from './bus'
import { applySplitLayout } from './split'
import { schedulePersist } from './persist'
/* ---------------- row 34 (A4): the right panel's drag handle ---------------- */

/** The handle sits on the panel's left edge; dragging sets --w-right (the
    grid reads it), clamped to [310, 60% of the window]; the width it lands
    on is persisted in settings (rightPanelWidth) and applied at boot. The
    handle hides on narrow screens (the panel is a fixed drawer there, row
    32) and when the panel is off. owner 2026-12-18: the floor rose from 280
    to 310 so the git panel's Commit / Stage all / Unstage all row stays on
    one line (it measured 252px of buttons + the section's 32px padding). */
const RIGHT_PANEL_MIN_W = 310

/** owner 2026-12-19: a folder-less chat shows the right panel only for the
    canvas (the Explorer belongs to projects), and there the panel button is
    the canvas toggle; a session with a work folder keeps the panel and the
    button toggles it as before. */
export function syncRightPanelVisibility(): void {
  const app = $('#app')
  if (!app) return
  const folder = layoutHooks.hasWorkFolder()
  if (folder) app.classList.remove('right-off')
  else app.classList.toggle('right-off', !layoutHooks.canvasViewOpen())
  const btn = $('#btnRightToggle')
  if (btn) {
    const tip = folder ? 'Files panel' : 'Canvas'
    btn.removeAttribute('title')
    btn.dataset.tip = tip
    btn.setAttribute('aria-label', folder ? 'Toggle files panel' : 'Toggle canvas')
  }
  positionDragHandle()
  applySplitLayout()
}

export function positionDragHandle(): void {
  const handle = $('#rightDragHandle')
  const app = $('#app')
  const panel = $('#rightPanel')
  if (!handle || !app || !panel) return
  // hidden while the canvas is expanded too: the panel sits under the
  // expanded view, and a resize strip over the preview would only move it
  // review 1 F5: beside the expanded editor the panel stays visible and
  // resizable (the editor's right edge follows --w-right)
  const hide = window.innerWidth <= 1150 || app.classList.contains('right-off') || layoutHooks.canvasExpanded()
  handle.style.display = hide ? 'none' : 'block'
  if (hide) return
  // the panel's TARGET left edge, not its current box: the grid animates
  // --w-right for .2s (a toggle, the stored width applied at boot), and a
  // rect read mid-transition would leave the handle where the edge was
  const w = parseFloat(getComputedStyle(app).getPropertyValue('--w-right'))
  const left = Number.isFinite(w) ? app.getBoundingClientRect().right - w : panel.getBoundingClientRect().left
  handle.style.left = `${Math.round(left) - 3}px`
}

export function applyRightPanelWidth(w: number | null): void {
  if (w === null) document.documentElement.style.removeProperty('--w-right')
  else {
    // the stored width was clamped at drag time on THAT window; the window can
    // be smaller now (a width dragged on a big monitor would otherwise land
    // past 60% of this one, or past the window itself): clamp the same way
    const maxW = Math.floor(window.innerWidth * 0.6)
    const clamped = Math.min(maxW, Math.max(RIGHT_PANEL_MIN_W, w))
    document.documentElement.style.setProperty('--w-right', `${clamped}px`)
  }
  positionDragHandle()
}

export function initRightPanelDrag(): void {
  const handle = $('#rightDragHandle')
  if (!handle) return
  handle.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return
    ev.preventDefault()
    // the .2s grid transition belongs to the toggle buttons: while dragging,
    // the panel must follow the cursor instantly (a transition would make it
    // lag and rubber-band behind), and the width must be the real one in any
    // environment - a throttled animation timeline would freeze it
    const app = $('#app')
    if (app) app.style.transition = 'none'
    // a preview iframe under the cursor would swallow the mousemove/mouseup
    // (shrinking the panel drags across the canvas): frames ignore the
    // pointer for the length of the drag
    const frames = [...document.querySelectorAll<HTMLIFrameElement>('iframe')]
    for (const f of frames) f.style.pointerEvents = 'none'
    const minW = RIGHT_PANEL_MIN_W
    const maxW = Math.floor(window.innerWidth * 0.6)
    let w = Math.min(maxW, Math.max(minW, window.innerWidth - ev.clientX))
    const move = (mv: MouseEvent): void => {
      w = Math.min(maxW, Math.max(minW, window.innerWidth - mv.clientX))
      document.documentElement.style.setProperty('--w-right', `${w}px`)
      positionDragHandle()
      layoutHooks.rightPanelDragged() // the canvas body re-measures while dragging
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      if (app) app.style.transition = ''
      for (const f of frames) f.style.pointerEvents = ''
      void persistRightPanelWidth(w)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  })
}

async function persistRightPanelWidth(w: number): Promise<void> {
  try {
    const next = await api.settings.set({ ...settings, rightPanelWidth: w })
    setSettings(next)
  } catch { /* the drag applied; the store keeps the last saved width */ }
}

/* row 49 part 14 (owner correction, replaces the earlier min-width text):
   the LEFT sidebar is back to a FIXED width - the 288px of --w-left, no
   resize handle, the persisted leftPanelWidth ignored. Row 42 part 12's
   machinery (LEFT_PANEL_MIN_W, positionLeftDragHandle, applyLeftPanelWidth,
   initLeftPanelDrag, persistLeftPanelWidth) is gone. Below the narrow
   breakpoint (<= 780px) it stays the drawer (toggleLeft). */

window.addEventListener('resize', () => {
  // the canvas re-pins its expanded section to the chat column's edge
  // (subscribed on the bus), then the split re-measures, then the canvas
  // preview frame re-measures: the order of the single handler it was
  emit('layout:resize-start', undefined)
  // row 47 part 4: the editor/chat split re-measures (and stacks below 1100px)
  applySplitLayout()
  emit('layout:resized', undefined)
  positionDragHandle()
})

// row 49 part 13: toggling the right panel animates the grid (#app has
// transition: grid-template-columns .2s) and fires no window resize event;
// the ResizeObserver makes the docked chat column and the editor follow the
// main area's width whenever it lands (the toggle's own applySplitLayout call
// reads the width mid-transition)
if (typeof ResizeObserver !== 'undefined') {
  const mainEl = $('main')
  if (mainEl) new ResizeObserver(() => applySplitLayout()).observe(mainEl)
}

/** The row 34 (A2) geometry, shared with row 43's editor section:
    expanded, the section is fixed from the chat column's left edge to the
    window's right, under the 48px top bar. Collapsed, the inline styles
    are reset (collapsedHeight keeps the panel-internal fill; '100%' for
    the canvas, '' for the editor, whose fill function re-applies it).
    At <=1150px the right panel is a drawer moved with transform, and a
    transformed ancestor becomes the containing block of position:fixed
    descendants: the expanded section would be laid out inside the 280px
    drawer (left = the chat column's offset, so no width at all). The open
    drawer sits at translateX(0), so dropping its transform while expanded
    changes nothing on screen and gives the section the viewport back. */
export function applyExpandedGeometry(sec: HTMLElement, on: boolean, collapsedHeight = '', rightInset = '0'): void {
  const main = $('main')
  const panel = $('#rightPanel')
  if (panel) panel.style.transform = on ? 'none' : ''
  if (on) {
    sec.style.position = 'fixed'
    sec.style.left = main ? `${Math.round(main.getBoundingClientRect().left)}px` : 'var(--w-left)'
    sec.style.right = rightInset
    sec.style.top = '48px'
    sec.style.bottom = '0'
    sec.style.height = 'auto'
    sec.style.borderRadius = '0'
    sec.style.zIndex = '40'
    sec.style.background = 'var(--bg)'
  } else {
    sec.style.position = ''
    sec.style.left = ''
    sec.style.right = ''
    sec.style.top = ''
    sec.style.bottom = ''
    sec.style.height = collapsedHeight
    sec.style.borderRadius = ''
    sec.style.zIndex = ''
    sec.style.background = ''
  }
}

/* ---------------- theme + panels ---------------- */

$('#btnTheme').addEventListener('click', () => {
  const html = document.documentElement
  const light = html.dataset.theme === 'light'
  html.dataset.theme = light ? 'dark' : 'light'
  $('#icoMoon').style.display = light ? '' : 'none'
  $('#icoSun').style.display = light ? 'none' : ''
  // the artifact preview frames follow the theme (the canvas subscribes)
  emit('theme:changed', { light: !light })
  toast(light ? 'Dark mode on' : 'Light mode on')
  schedulePersist()
})

function toggleLeft(): void {
  const panel = $('#leftPanel')
  // row 49 parts 8/14: the sidebar is always visible at normal widths (the
  // fixed 288px of --w-left, no resize handle); the button is the drawer
  // toggle only below the narrow breakpoint (the CSS hides it at >= 781px)
  if (window.innerWidth <= 780) panel.classList.toggle('open')
}
function toggleRight(): void {
  // owner 2026-12-19: in a folder-less chat the button opens and closes
  // the canvas, never an empty Explorer
  if (!layoutHooks.hasWorkFolder()) {
    layoutHooks.toggleCanvas()
    return
  }
  const app = $('#app')
  const panel = $('#rightPanel')
  if (window.innerWidth <= 1150) panel.classList.toggle('open')
  else app.classList.toggle('right-off')
  positionDragHandle()
  // row 49 part 13: the toggle changes the main area's width, and the docked
  // chat column + editor widths are recomputed from it (applySplitLayout)
  applySplitLayout()
}
$('#btnLeftToggle').addEventListener('click', toggleLeft)
$('#btnRightToggle').addEventListener('click', toggleRight)

/* ---------------- window controls (frameless) ---------------- */

$('#btnMinimize').addEventListener('click', () => api.win.minimize())
$('#btnMaximize').addEventListener('click', () => api.win.toggleMaximize())
$('#btnCloseWin').addEventListener('click', () => api.win.close())
const syncMaxIcons = (maximized: boolean) => {
  $('#icoMax').style.display = maximized ? 'none' : ''
  $('#icoRestore').style.display = maximized ? '' : 'none'
}
api.win.onMaximized(syncMaxIcons)
void api.win.isMaximized().then(syncMaxIcons)
