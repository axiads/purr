/* shell: the main area's editor/chat split and the chat dock width */
import { settings, setSettings } from './settings'
import { $, api } from './dom'
import { SPLIT_MIN_PX, SPLIT_DIVIDER_PX, isStackedSplit, splitSizes, SPLIT_MIN_PX_STACKED, ratioFromOffset } from '../../../shared/layoutUx'
import { layoutHooks } from './hooks'
import { splitOrder, dockWidthFromPointer } from '../../../shared/uxBatch4a'
/* ---------------- row 43 / row 47 part 4: the editor view ----------------
   Row 47 part 4: the editor lives in the main area beside the chat, VS Code
   style (the editor left, the chat right), about half each with a draggable
   divider; the ratio is persisted in settings (editorSplitRatio). The
   maximise button gives the editor the whole main area and restores the
   split; closing the last tab returns to the chat only. Row 56 part 6:
   side by side the chat moves to the LEFT of the editor (sidebar | chat |
   editor | Explorer), still the fixed-width dock with its divider. Below 1100px the two
   stack vertically (the editor on top). The explorer module reaches all of
   it through the hooks injected at boot. */
let editorViewOpen = false
export let editorExpanded = false
/** the ratio in use (settings.editorSplitRatio, or the 0.5 default) */
export let editorSplitRatio: number | null = null
/** row 49 part 13: the chat dock's width in use (settings.chatDockWidth,
    normalized to [360, 600] by the settings store; null = the 420px
    default). Side by side only: the stacked split keeps editorSplitRatio. */
export let chatDockWidth: number | null = null

const CHAT_DOCK_MIN = 360
const CHAT_DOCK_MAX = 600
const CHAT_DOCK_DEFAULT = 420

const clampDockWidth = (w: number): number => Math.min(CHAT_DOCK_MAX, Math.max(CHAT_DOCK_MIN, Math.round(w)))

/** row 49 part 13: the chat dock's width now - the live value (the drag) or
    the persisted setting, the 420px default otherwise, capped so the editor
    keeps at least SPLIT_MIN_PX beside it. */
function chatDockWidthPx(): number {
  const want = clampDockWidth(chatDockWidth ?? settings.chatDockWidth ?? CHAT_DOCK_DEFAULT)
  const rect = $('main')?.getBoundingClientRect()
  if (!rect) return want
  const maxFit = Math.floor(rect.width) - SPLIT_MIN_PX - SPLIT_DIVIDER_PX
  return maxFit < CHAT_DOCK_MIN ? CHAT_DOCK_MIN : Math.min(want, maxFit)
}

/** Lays the main area out for the editor state: hidden (chat only), split
    (editor | divider | chat, or stacked below 1100px) or maximised (the
    editor alone). Called on every state change and on window resize. */
export function applySplitLayout(): void {
  const main = $('main')
  const sec = $('#editorSection')
  const body = $('#editorBody')
  const divider = $('#splitDivider')
  const chat = $('#chatColumn')
  if (!main || !sec || !body || !divider || !chat) return
  const projectShown = layoutHooks.projectViewShown()
  const stacked = isStackedSplit(window.innerWidth)
  main.style.flexDirection = editorViewOpen && stacked ? 'column' : ''
  // row 56 part 6: the flex order puts the chat left of the editor side by
  // side; every other state keeps the document order
  const order = splitOrder(editorViewOpen && !projectShown && !editorExpanded && !stacked)
  chat.style.order = order.chat
  divider.style.order = order.divider
  sec.style.order = order.editor
  if (!editorViewOpen || projectShown) {
    sec.style.display = 'none'
    divider.style.display = 'none'
    chat.style.display = projectShown ? 'none' : ''
    sec.style.flex = ''
    sec.style.width = ''
    sec.style.height = ''
    chat.style.flex = ''
    return
  }
  // the editor section is a flex column whose body takes the free height
  // (row 45 part 1: without it the textarea never became the scroller)
  sec.style.display = 'flex'
  sec.style.flexDirection = 'column'
  sec.style.overflow = 'hidden'
  body.style.display = 'flex'
  body.style.flexDirection = 'column'
  body.style.flex = '1'
  body.style.minHeight = '0'
  body.style.position = 'relative'
  body.style.overflow = 'hidden'
  if (editorExpanded) {
    sec.style.flex = '1 1 0'
    sec.style.width = ''
    sec.style.height = ''
    divider.style.display = 'none'
    chat.style.display = 'none'
    chat.style.flex = ''
    return
  }
  chat.style.display = ''
  divider.style.display = 'block'
  const rect = main.getBoundingClientRect()
  if (stacked) {
    // below 1100px the two stack vertically (row 47 part 4): the ratio still
    // splits them
    const sizes = splitSizes(rect.height, editorSplitRatio, SPLIT_MIN_PX_STACKED, SPLIT_MIN_PX_STACKED)
    sec.style.flex = `0 0 ${sizes.editor}px`
    sec.style.width = ''
    sec.style.height = `${sizes.editor}px`
    chat.style.flex = ''
  } else {
    // row 49 part 13: side by side, the editor takes the free space and the
    // chat is the docked column (~420px by default, resizable within
    // [360, 600] by its divider) instead of the old half-and-half split;
    // row 56 part 6: the dock is on the editor's LEFT (splitOrder above)
    const dockW = chatDockWidthPx()
    sec.style.flex = '1 1 0'
    sec.style.width = `${Math.max(SPLIT_MIN_PX, Math.floor(rect.width) - dockW - SPLIT_DIVIDER_PX)}px`
    sec.style.height = ''
    chat.style.flex = `0 0 ${dockW}px`
  }
  divider.setAttribute('aria-orientation', stacked ? 'horizontal' : 'vertical')
  divider.style.width = stacked ? '' : `${SPLIT_DIVIDER_PX}px`
  divider.style.height = stacked ? `${SPLIT_DIVIDER_PX}px` : ''
  divider.style.cursor = stacked ? 'row-resize' : 'col-resize'
  // row 56 part 6: the line sits on the editor's side of the divider
  divider.style.borderLeft = ''
  divider.style.borderRight = stacked ? '' : '1px solid var(--border)'
  divider.style.borderTop = stacked ? '1px solid var(--border)' : ''
}

export function openEditorView(): void {
  if (editorViewOpen) return
  editorViewOpen = true
  syncEditorExpandButton()
  applySplitLayout()
}

export function closeEditorView(): void {
  if (!editorViewOpen) return
  editorViewOpen = false
  editorExpanded = false
  syncEditorExpandButton()
  applySplitLayout()
}

function syncEditorExpandButton(): void {
  const btn = $<HTMLButtonElement>('#btnEditorExpand')
  if (!btn) return
  const on = editorExpanded
  btn.setAttribute('aria-label', on ? 'Restore the split with the chat' : 'Maximise editor')
  btn.setAttribute('title', on ? 'Restore the split with the chat (Esc)' : 'Maximise editor')
  const icoExpand = $('#icoEditorExpand')
  const icoCollapse = $('#icoEditorCollapse')
  if (icoExpand) icoExpand.style.display = on ? 'none' : ''
  if (icoCollapse) icoCollapse.style.display = on ? '' : 'none'
}

/** The maximise button: the editor alone in the main area (on) or the
    split with the chat (off). */
export function setEditorExpanded(on: boolean): void {
  editorExpanded = on && editorViewOpen
  syncEditorExpandButton()
  applySplitLayout()
}

export function initSplitDivider(): void {
  const divider = $('#splitDivider')
  if (!divider) return
  divider.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return
    ev.preventDefault()
    const main = $('main')
    if (!main) return
    // a preview iframe under the cursor would swallow the mousemove/mouseup
    const frames = [...document.querySelectorAll<HTMLIFrameElement>('iframe')]
    for (const f of frames) f.style.pointerEvents = 'none'
    const stacked = isStackedSplit(window.innerWidth)
    const move = (mv: MouseEvent): void => {
      const rect = main.getBoundingClientRect()
      if (stacked) {
        editorSplitRatio = ratioFromOffset(mv.clientY - rect.top, rect.height, SPLIT_MIN_PX_STACKED, SPLIT_MIN_PX_STACKED)
      } else {
        // row 49 part 13: side by side the divider drags the chat dock's
        // width (the editor follows with its free space); row 56 part 6:
        // the dock is on the left, so its width grows with the pointer
        chatDockWidth = clampDockWidth(dockWidthFromPointer(mv.clientX, rect.left, SPLIT_DIVIDER_PX))
      }
      applySplitLayout()
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      for (const f of frames) f.style.pointerEvents = ''
      if (stacked) void persistEditorSplitRatio(editorSplitRatio)
      else void persistChatDockWidth(chatDockWidth)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  })
  // double-click resets: side by side the dock goes back to the 420px
  // default (the persisted setting goes back to null), stacked keeps the
  // row 47 half-and-half reset
  divider.addEventListener('dblclick', () => {
    if (isStackedSplit(window.innerWidth)) {
      editorSplitRatio = null
      // re-layout once the reset is stored: chatDockWidthPx/ratio read the
      // persisted value until the live one wins
      void persistEditorSplitRatio(null).then(() => applySplitLayout())
    } else {
      chatDockWidth = null
      void persistChatDockWidth(null).then(() => applySplitLayout())
    }
    applySplitLayout()
  })
}

async function persistEditorSplitRatio(r: number | null): Promise<void> {
  try {
    const next = await api.settings.set({ ...settings, editorSplitRatio: r })
    setSettings(next)
  } catch { /* the drag applied; the store keeps the last saved ratio */ }
}

/** row 49 part 13: the chat dock's width persists in settings (the store
    normalizes it into [360, 600]; null = the default). */
async function persistChatDockWidth(w: number | null): Promise<void> {
  try {
    const next = await api.settings.set({ ...settings, chatDockWidth: w })
    setSettings(next)
  } catch { /* the drag applied; the store keeps the last saved width */ }
}

/** Esc leaves the expanded editor (after the canvas had its turn). */
export function leaveExpandedEditor(): void {
  if (editorExpanded && editorViewOpen) setEditorExpanded(false)
}
export function setEditorSplitRatio(v: number | null): void { editorSplitRatio = v }
export function setChatDockWidth(v: number | null): void { chatDockWidth = v }
