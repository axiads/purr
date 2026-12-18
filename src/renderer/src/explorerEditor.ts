/* ============================================================
   Row 43 (explorer-editor): the right-panel Explorer tree and
   the internal editor (tab strip + text editor + read-only
   previews). Module pattern of settingsView/setupView: main.ts
   injects the hooks it owns (session, toast, persistence,
   attach-to-context, the row 34 A2 expand geometry); this
   module owns the tree state, the tab state and the DOM of its
   two sections. Frozen visual language only: existing classes
   and CSS variables, the row 43 structural classes (.etree-*,
   .etab*, .e*) reuse the frozen tokens. Zero dependencies: the
   colouring is highlight.ts, the icons are fileIcons.ts.
   ============================================================ */
import { renderCodeTokens } from './highlight'
import { fileIcon, fileIconSvg, folderIcon, plainIconSvg, treeChevronSvg } from './fileIcons'
import { shouldShowGeneratedNotice } from '../../shared/generatedFile'
import { joinWorkRel } from '../../shared/attachPaths'
import { detectLineEnding, toLf, withLineEnding, type LineEnding } from '../../shared/lineEndings'
import { treeStatusGlyph, treeStatusSeverity, scmPathParts } from '../../shared/scm'
import { findMatches } from '../../shared/find'
import { parseLineNumber, lineStartOffset, lineLength } from '../../shared/goto'
import { afterRunTarget, htmlPreviewServeId, isHtmlPreviewTab, parseProjectViewSessionId, relsAtOrUnder, tabWheelScrollLeft, type FolderAction, type FolderMenuItem } from '../../shared/layoutUx'
// row 87 item 6: the html preview reuses the canvas's serving path (the
// same purr-artifact: protocol, CSP and guards as the chat's html previews);
// the domain exposes it through its public index.ts (the boundary rule)
import { serveArtifacts, servedInline } from './domains/canvas/index'
import { newArtifactId } from '../../shared/artifacts'

const api = window.purr

/** The slice of the Session this module reads/writes (main.ts's
    Session structurally satisfies it; editorTabs/editorActive are
    the row 43 part 2 persisted tabs). */
export interface ExplorerSession {
  id: string
  workFolder: string | null
  files: string[]
  editorTabs?: string[] | null
  editorActive?: string | null
  /** row 45 part 2: the editor's word wrap, remembered per session */
  editorWrap?: boolean
  messages?: Array<{ kind?: string; agentRunId?: string | null }>
}

export interface ExplorerEditorHooks {
  getSession(): ExplorerSession | null
  toast(msg: string, icon?: string): void
  schedulePersist(): void
  /** the persisted state must carry the work folder before an explorer
      call reads it from main (the 300ms persist debounce) */
  flushPersist(): Promise<void>
  /** what '+ Add' does for absolute paths (main.ts owns the file list) */
  attachFiles(absPaths: string[]): void
  setRightView(mode: 'normal' | 'canvas' | 'editor'): void
  /** true while the canvas or the editor view owns the right panel */
  isRightViewOpen(): boolean
  openEditorView(): void
  closeEditorView(): void
  toggleEditorExpand(): void
  isEditorExpanded(): boolean
  /** row 47 part 1: the project view shows a project's folder through a
      pseudo session; opening or attaching a file first selects (or
      creates) a real session in that project */
  ensureSession(): void
  /** row 47 part 6: the Explorer root row's folder menu and its actions
      (main.ts owns the session's work folder) */
  folderMenu(): FolderMenuItem[]
  folderAction(action: FolderAction): void
  /** row 59 part 2: the 'Choose folder' of a folder main refused (never
      approved through the picker): the picker again, then a refresh */
  chooseFolderAgain(): Promise<void>
}

/* ---------------- state ---------------- */

interface Tab {
  rel: string
  name: string
  kind: 'text' | 'image' | 'pdf' | 'document' | 'notice' | 'diff'
  lang: string
  /** the text as last loaded from disk (text/pdf kinds); row 79 (O2): a
      text tab keeps it with LF line breaks, the form the textarea gives
      back, so a CRLF file is not dirty on open */
  baseline: string
  /** row 79 (O2): the line ending of the file on disk (a text tab); a save
      writes the text back with it, so CRLF stays CRLF */
  eol?: LineEnding
  /** the live edits, kept while the tab is not the visible one */
  draft?: string
  dirty: boolean
  dataUrl?: string
  notice?: string
  /** row 77: the purr-pdf: URL main built for Chromium's PDF viewer (null:
      the text view only); pdfText = the 'Text' toggle is on (in memory) */
  viewUrl?: string | null
  pdfText?: boolean
  /** row 77: why a PDF has no extracted text (scanned, too large, ...) */
  textNote?: string
  /** row 77 part 3: the format of a 'document' tab (extracted text) */
  docFormat?: 'docx' | 'xlsx'
  /** the checkpoint run id of the last save; the editor's Undo covers it */
  lastRunId?: string | null
  /** the agent changed the file on disk while this tab had unsaved edits */
  conflict?: boolean
  /** row 45 part 4: the diff text of a 'diff' tab (read-only, never
      persisted: the diff is regenerated from git on every click) */
  diffText?: string
  /** row 49 part 10: the wrap choice the user made for THIS tab with the
      hidden Alt+Z toggle; undefined = automatic (wrap on, off for a
      minified file). Never persisted: tabs come back clean (row 43). */
  wrapExplicit?: boolean
  /** row 87 item 6: the Preview toggle of an html tab is on (Code is the
      default view). In memory only, like pdfText. */
  htmlPreview?: boolean
}

let hooks: ExplorerEditorHooks | null = null

let tabs: Tab[] = []
let activeRel: string | null = null
/** the session id whose tabs are in memory (tabs persist per session) */
let tabsLoadedFor: string | null = null
let tabsLoading = false
/** the load in flight, so a file click during it waits instead of being lost */
let tabsLoadPromise: Promise<void> | null = null
/** Review 1 F4 (QUESTIONS.md, drafts): the session the live `tabs` belong
    to, and the tabs of the other sessions kept in memory for the life of
    the app, unsaved drafts included - a session switch must not drop
    unsaved edits without the dirty-tab confirm. Never written to disk:
    after a restart the persisted rel paths reopen clean. */
let tabsOwner: string | null = null
const otherSessionTabs = new Map<string, { tabs: Tab[]; activeRel: string | null }>()

// tree state
let treeFolder: string | null = null
let expandedDirs = new Set<string>()
const dirEntries = new Map<string, import('../../shared/contracts/types').ExplorerEntry[]>()
let gitChanges = new Map<string, import('../../shared/contracts/types').GitChange>()
let agentChanges = new Map<string, import('../../shared/contracts/types').GitChangeStatus>()
let treeError: string | null = null
/** row 59 part 2: the tree's error is main's refusal of a folder it never
    approved; the tree then offers Choose folder (the picker) */
let treeNeedsFolder = false

// find bar state
let highlightTimer: number | null = null
let pendingCloseRel: string | null = null
let ctxRel: string | null = null
/** row 87 item 7: the item the tree's Delete confirm is asking about, and
    the click point the confirm box sits at (where the menu was). */
let ctxDeleteRel: string | null = null
let ctxMenuX = 0
let ctxMenuY = 0
/** row 87 item 8: the active tab the strip was last scrolled to, so the
    scrollIntoView runs only when the active tab actually changes. */
let lastTabScrollRel: string | null = null
/** row 87 item 6: the transient artifact id of each html tab's preview and
    the text it serves (review 87 F3: new text gets a new id, so the frame
    URL changes with the text and a cached page never shows; the old entry
    is dropped, never stacked). */
const htmlPreviewIds = new Map<string, { id: string; content: string }>()

/** VS Code's default tab size; the row says "Tab inserts spaces"
    without fixing a count (recorded in the run's QUESTIONS.md). */
const EDITOR_TAB_SPACES = 4

/** Row 45 part 10: the folders the tree starts with expanded (root + these
    source folders one level, so files are visible without clicking). The
    generated folders (EXPLORER_DIM_FOLDERS) are never auto-expanded. */
const SOURCE_FOLDERS: ReadonlySet<string> = new Set([
  // review 1 F8: the list the run's QUESTIONS.md names (the row's "src,
  // public, tests, app, lib, components..."), not only its first six
  'src', 'lib', 'app', 'test', 'tests', 'spec', 'specs', 'public', 'components',
  'pages', 'routes', 'server', 'client', 'scripts', 'docs',
])

/** Row 45 part 10: the expansion state per work folder, kept for the life
    of the app (switching sessions and back restores it). Not persisted to
    disk: the tree re-derives its defaults on a restart (recorded in the
    run's QUESTIONS.md). */
const treeExpandMemory = new Map<string, Set<string>>()

function loadTreeExpandMemory(workFolder: string): void {
  const mem = treeExpandMemory.get(workFolder)
  expandedDirs = mem ? new Set(mem) : new Set()
}

function rememberExpandChange(rel: string, expanded: boolean): void {
  if (treeFolder === null) return
  let mem = treeExpandMemory.get(treeFolder)
  if (!mem) {
    mem = new Set()
    treeExpandMemory.set(treeFolder, mem)
  }
  if (expanded) mem.add(rel)
  else mem.delete(rel)
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T | null =>
  document.querySelector(sel) as T | null

function basename(rel: string): string {
  const i = rel.lastIndexOf('/')
  return i >= 0 ? rel.slice(i + 1) : rel
}

function parentDir(rel: string): string {
  const i = rel.lastIndexOf('/')
  return i > 0 ? rel.slice(0, i) : ''
}

function emptyHint(text: string): HTMLElement {
  const el = document.createElement('div')
  el.className = 'empty-hint'
  el.textContent = text
  return el
}

/** row 50: the editor section is on screen (main.ts lays it out) */
function editorShown(): boolean {
  const sec = document.querySelector<HTMLElement>('#editorSection')
  return !!sec && sec.style.display !== 'none' && sec.style.display !== ''
}

function activeTab(): Tab | null {
  return tabs.find((t) => t.rel === activeRel) ?? null
}

/** The change of a path with the row 45 flags (untracked/conflicted): git
    wins, the agent's checkpoints fill the gaps (part 6: "even outside
    git") as a plain status change - an agent edit reads M. */
function changeFor(rel: string): import('../../shared/contracts/types').GitChange | null {
  const g = gitChanges.get(rel)
  if (g) return g
  const a = agentChanges.get(rel)
  return a ? { path: rel, status: a } : null
}

/** A folder shows the dot when something below it changed (part 6). */
function folderHasChanges(rel: string): boolean {
  const prefix = `${rel}/`
  for (const p of gitChanges.keys()) if (p.startsWith(prefix)) return true
  for (const p of agentChanges.keys()) if (p.startsWith(prefix)) return true
  return false
}

/** Row 45 part 10 (owner addition): the colour variable of the MOST SEVERE
    change below a folder - the dot takes that colour, like VS Code. Null
    when nothing below changed. */
function folderGlyphColor(rel: string): string | null {
  const prefix = `${rel}/`
  let bestSev = 0
  let bestColor: string | null = null
  const consider = (c: import('../../shared/contracts/types').GitChange): void => {
    if (!c.path.startsWith(prefix)) return
    const sev = treeStatusSeverity(c)
    if (sev > bestSev) {
      bestSev = sev
      bestColor = treeStatusGlyph(c).colorVar
    }
  }
  for (const c of gitChanges.values()) consider(c)
  for (const [path, status] of agentChanges.entries()) consider({ path, status })
  return bestColor
}

function collectRunIds(s: ExplorerSession): string[] {
  const ids: string[] = []
  for (const m of s.messages ?? []) {
    if (m && m.kind === 'run' && typeof m.agentRunId === 'string' && m.agentRunId !== '') ids.push(m.agentRunId)
  }
  return ids
}

/* ---------------- init ---------------- */

export function initExplorerEditor(h: ExplorerEditorHooks): void {
  hooks = h
  wireExplorerSection()
  wireEditorSection()
  wireContextMenu()
  wireDirtyConfirm()
}

/* owner 2026-12-18: the Explorer header's search icon opens a field that
   finds files in the open project; main walks with the row 40 skip rules
   (explorerSearchFiles) and this module ranks the hits into result rows. */
let searchOpen = false
let searchTimer: ReturnType<typeof setTimeout> | null = null
/** bumped by every search and by closing the field: an answer that comes back
    after a newer query, a close or a session switch is dropped */
let searchSeq = 0
function setExplorerSearch(open: boolean): void {
  searchOpen = open
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  searchSeq++
  const row = $('#explorerSearchRow')
  const input = $<HTMLInputElement>('#explorerSearchInput')
  const results = $('#explorerSearchResults')
  if (row) row.style.display = open ? '' : 'none'
  if (!open) {
    if (results) {
      results.textContent = ''
      results.style.display = 'none'
    }
    return
  }
  if (input) {
    input.focus()
    input.select()
  }
  void runExplorerSearch()
}
async function runExplorerSearch(): Promise<void> {
  const h = hooks
  const s = h?.getSession()
  const input = $<HTMLInputElement>('#explorerSearchInput')
  if (!h || !s?.workFolder || !input || !searchOpen) return
  const seq = ++searchSeq
  const query = input.value.trim()
  if (query === '') {
    renderExplorerSearchResults([], query)
    return
  }
  let res: { matches: string[]; error: string | null }
  try {
    res = await api.explorer.search({ sessionId: s.id, query })
  } catch {
    if (seq === searchSeq) h.toast('The search failed.', '!')
    return
  }
  if (seq !== searchSeq || !searchOpen || hooks?.getSession()?.id !== s.id) return
  if (res.error) {
    h.toast(res.error, '!')
    return
  }
  renderExplorerSearchResults(res.matches, query)
}
/** owner 2026-12-18: the matched part of a result row is highlighted (VS
    Code), so the owner sees at a glance why a file matched. */
function appendWithHits(el: HTMLElement, text: string, query: string): void {
  const q = query.toLowerCase()
  const lower = text.toLowerCase()
  let from = 0
  let i = q === '' ? -1 : lower.indexOf(q)
  while (i >= 0) {
    if (i > from) el.appendChild(document.createTextNode(text.slice(from, i)))
    const hit = document.createElement('span')
    hit.className = 'ex-s-hit'
    hit.textContent = text.slice(i, i + q.length)
    el.appendChild(hit)
    from = i + q.length
    i = lower.indexOf(q, from)
  }
  if (from < text.length) el.appendChild(document.createTextNode(text.slice(from)))
}
function renderExplorerSearchResults(matches: string[], query: string): void {
  const box = $('#explorerSearchResults')
  if (!box) return
  box.textContent = ''
  if (matches.length === 0) {
    box.style.display = 'none'
    return
  }
  box.style.display = ''
  for (const rel of matches.slice(0, 50)) {
    const parts = scmPathParts(rel)
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'ex-s-row'
    row.dataset.rel = rel
    const name = document.createElement('span')
    appendWithHits(name, parts.name, query)
    row.appendChild(name)
    if (parts.dir !== '') {
      const dir = document.createElement('span')
      dir.className = 'ex-s-dir'
      appendWithHits(dir, parts.dir, query)
      row.appendChild(dir)
    }
    box.appendChild(row)
  }
}
async function pickSearchResult(rel: string): Promise<void> {
  setExplorerSearch(false)
  await openEditorFile(rel)
}

function wireExplorerSection(): void {
  $('#btnExplorerRefresh')?.addEventListener('click', () => { void refreshExplorer() })
  // owner 2026-12-18: the header's search icon toggles the file-search field
  $('#btnExplorerSearch')?.addEventListener('click', () => setExplorerSearch(!searchOpen))
  const searchInput = $<HTMLInputElement>('#explorerSearchInput')
  searchInput?.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(() => { void runExplorerSearch() }, 120)
  })
  searchInput?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      setExplorerSearch(false)
      return
    }
    if (ev.key === 'Enter') {
      ev.preventDefault()
      // Enter inside the debounce: the list still shows the previous query
      if (searchTimer) {
        clearTimeout(searchTimer)
        searchTimer = null
        void runExplorerSearch()
        return
      }
      const first = $('#explorerSearchResults .ex-s-row') as HTMLElement | null
      if (first?.dataset.rel) void pickSearchResult(first.dataset.rel)
      else void runExplorerSearch()
    }
  })
  $('#explorerSearchResults')?.addEventListener('click', (ev) => {
    const row = (ev.target as HTMLElement).closest('.ex-s-row') as HTMLElement | null
    if (!row?.dataset.rel) return
    void pickSearchResult(row.dataset.rel)
  })
  // row 47 part 6: the root row's menu and the empty state's Choose folder
  $('#btnExplorerChoose')?.addEventListener('click', () => { hooks?.folderAction('change') })
  // owner 2026-12-18: the picker button carries the open-folder glyph
  const chooseBtn = $<HTMLButtonElement>('#btnExplorerChoose')
  if (chooseBtn && !chooseBtn.querySelector('svg')) {
    chooseBtn.innerHTML = plainIconSvg(folderIcon(true), 12) + chooseBtn.innerHTML
  }
  $('#btnExplorerRootMenu')?.addEventListener('click', (ev) => {
    ev.stopPropagation()
    const menu = $('#explorerFolderMenu')
    if (menu?.classList.contains('open')) hideFolderMenu()
    else showFolderMenu(ev.currentTarget as HTMLElement)
  })
  $('#explorerFolderMenu')?.addEventListener('click', (ev) => {
    const item = (ev.target as HTMLElement).closest('[data-folder-action]') as HTMLButtonElement | null
    if (!item || item.disabled) return
    const action = item.dataset.folderAction as FolderAction
    hideFolderMenu()
    hooks?.folderAction(action)
  })
  const tree = $('#explorerTree')
  tree?.addEventListener('click', (ev) => {
    const row = (ev.target as HTMLElement).closest('.etree-row') as HTMLElement | null
    if (!row?.dataset.rel) return
    const rel = row.dataset.rel
    const kind = row.dataset.kind
    if (kind === 'dir') void toggleExpand(rel)
    else void openEditorFile(rel)
  })
  // part 4: the context menu's "Add to context" item
  tree?.addEventListener('contextmenu', (ev) => {
    const row = (ev.target as HTMLElement).closest('.etree-row') as HTMLElement | null
    if (row) onTreeContextMenu(ev, row)
  })
}

function wireEditorSection(): void {
  const strip = $('#editorTabs')
  strip?.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest('.etab') as HTMLElement | null
    const rel = btn?.dataset.rel
    if (!btn || !rel) return
    if ((ev.target as HTMLElement).closest('.etab-x, .etab-dot')) {
      // row 49 part 12: the x AND the dirty dot are the close affordances
      // (the dot shows in place of the x on a dirty tab); dirty tabs still
      // confirm like before
      requestCloseTab(rel)
      return
    }
    if (rel !== activeRel) activateTab(rel)
  })
  // the row: middle-click closes a tab (dirty tabs confirm like the x)
  strip?.addEventListener('auxclick', (ev) => {
    if (ev.button !== 1) return
    const btn = (ev.target as HTMLElement).closest('.etab') as HTMLElement | null
    const rel = btn?.dataset.rel
    if (!btn || !rel) return
    ev.preventDefault()
    requestCloseTab(rel)
  })
  // row 87 item 8: the tab bar scrolls horizontally and hides its scrollbar,
  // so a vertical wheel over it has no visible effect; the wheel scrolls the
  // bar sideways instead (tabWheelScrollLeft normalises the DOM's delta modes)
  const tabList = $('#editorTabList')
  tabList?.addEventListener('wheel', (ev) => {
    if (ev.deltaX !== 0 || ev.deltaY === 0) return
    if (tabList.scrollWidth <= tabList.clientWidth) return
    ev.preventDefault()
    tabList.scrollLeft += tabWheelScrollLeft(ev.deltaY, ev.deltaMode)
  }, { passive: false })
  $('#btnEditorAttach')?.addEventListener('click', () => {
    const tab = activeTab()
    if (tab) attachRelToContext(tab.rel)
  })
  // row 49 part 10: the Wrap button is gone (wrap is automatic, the hidden
  // Alt+Z toggle stays in the textarea's keydown)
  $('#btnEditorUndo')?.addEventListener('click', () => { void undoActiveSave() })
  $('#btnEditorExpand')?.addEventListener('click', () => { hooks?.toggleEditorExpand() })
  $('#btnEditorClose')?.addEventListener('click', () => { closeEditorViewSafe() })
  $('#btnConflictReload')?.addEventListener('click', () => { void resolveConflict('reload') })
  $('#btnConflictKeep')?.addEventListener('click', () => { void resolveConflict('keep') })
  const findInput = $<HTMLInputElement>('#editorFindInput')
  findInput?.addEventListener('keydown', (ev) => {
    // owner 2026-12-18: with the focus inside the field, the shortcut still
    // toggles: a second Ctrl/Cmd+F closes the bar
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f') {
      ev.preventDefault()
      toggleFindBar(false)
      return
    }
    if (ev.key === 'Enter') {
      ev.preventDefault()
      findInFile(ev.shiftKey ? -1 : 1)
    } else if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      toggleFindBar(false)
    }
  })
  $('#btnFindPrev')?.addEventListener('click', () => { findInFile(-1) })
  $('#btnFindNext')?.addEventListener('click', () => { findInFile(1) })
  // owner 2026-12-18: the go-to-line bar opens on Ctrl/Cmd+G, Enter jumps
  const goInput = $<HTMLInputElement>('#editorGoInput')
  goInput?.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'g') {
      ev.preventDefault()
      toggleGoBar(false)
      return
    }
    if (ev.key === 'Enter') {
      ev.preventDefault()
      ev.stopPropagation()
      goToLine()
    } else if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      toggleGoBar(false)
    }
  })
}

function wireContextMenu(): void {
  const menu = $('#explorerCtxMenu')
  $('#btnCtxAddToContext')?.addEventListener('click', () => {
    const rel = ctxRel
    hideContextMenu()
    if (rel) attachRelToContext(rel)
  })
  // row 87 item 7: 'Delete' (files AND folders) asks inline, naming the item
  $('#btnCtxDelete')?.addEventListener('click', () => {
    const rel = ctxRel
    hideContextMenu()
    if (rel) showDeleteConfirm(rel)
  })
  $('#btnCtxDeleteCancel')?.addEventListener('click', () => { hideDeleteConfirm() })
  $('#btnCtxDeleteConfirm')?.addEventListener('click', () => {
    const rel = ctxDeleteRel
    hideDeleteConfirm()
    if (rel) void trashCtxItem(rel)
  })
  // the menu closes on the next click elsewhere, scroll or Escape
  document.addEventListener('click', (ev) => {
    const folderMenu = $('#explorerFolderMenu')
    if (!folderMenu?.contains(ev.target as HTMLElement)) hideFolderMenu()
    if (menu?.contains(ev.target as HTMLElement)) return
    const confirmBox = $('#explorerDeleteConfirm')
    if (confirmBox?.contains(ev.target as HTMLElement)) return
    hideContextMenu()
    hideDeleteConfirm()
  })
  window.addEventListener('scroll', () => { hideContextMenu(); hideFolderMenu(); hideDeleteConfirm() }, true)
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { hideContextMenu(); hideFolderMenu(); hideDeleteConfirm() }
  })
}

function wireDirtyConfirm(): void {
  $('#btnDirtyKeep')?.addEventListener('click', () => {
    pendingCloseRel = null
    $('#editorDirtyModal')?.classList.remove('open')
  })
  $('#btnDirtyDiscard')?.addEventListener('click', () => {
    const rel = pendingCloseRel
    pendingCloseRel = null
    $('#editorDirtyModal')?.classList.remove('open')
    if (rel) closeTab(rel)
  })
  $('#editorDirtyModal')?.addEventListener('click', (ev) => {
    if (ev.target === $('#editorDirtyModal')) {
      pendingCloseRel = null
      $('#editorDirtyModal')?.classList.remove('open')
    }
  })
}

/* ---------------- session sync (renderAll / switchSession) ---------------- */

/** The explorer section's own visibility rule: shown when the session
    has a work folder and no right-panel view is open. Row 45 part 10:
    while it shows, the section takes the panel's free height and the
    tree scrolls on its own (the panel stops being the scroller). */
export function explorerSyncSection(): void {
  if (!hooks) return
  const sec = $('#explorerSection')
  if (!sec) return
  const s = hooks.getSession()
  // row 47 part 6: the Explorer shows whenever no right-panel view is open;
  // without a work folder it carries the empty state (Choose folder), the
  // 'Work folder' section it replaces is gone
  const hasFolder = !!s?.workFolder
  const show = !!s && !hooks.isRightViewOpen()
  sec.style.display = show ? '' : 'none'
  renderFolderRoot()
  const panel = $('#rightPanel')
  if (!panel) return
  if (show && hasFolder) {
    panel.style.display = 'flex'
    panel.style.flexDirection = 'column'
    sec.style.flex = '1'
    // row 45 part 4/10: the SCM panel stacks below the Explorer in the same
    // flex column - the section keeps a usable minimum so the tree never
    // collapses to nothing when SCM, Files and Work folder crowd the panel
    // (the panel itself scrolls); the tree keeps its own scroll above it
    sec.style.minHeight = '140px'
    sec.style.display = 'flex'
    sec.style.flexDirection = 'column'
    const tree = $('#explorerTree')
    if (tree) {
      tree.style.flex = '1'
      tree.style.minHeight = '0'
      tree.style.overflowY = 'auto'
    }
  } else {
    panel.style.display = ''
    panel.style.flexDirection = ''
    sec.style.flex = ''
    sec.style.minHeight = ''
    sec.style.flexDirection = ''
    if (show) sec.style.display = ''
    const tree = $('#explorerTree')
    if (tree) {
      tree.style.flex = ''
      tree.style.minHeight = ''
      tree.style.overflowY = ''
    }
  }
}

/** Row 47 part 6: the root row (folder icon, folder name, the full path in
    the title, the folder menu) with a folder; the empty state (Choose
    folder) without one. */
function renderFolderRoot(): void {
  const s = hooks?.getSession() ?? null
  const root = $('#explorerRoot')
  const empty = $('#explorerEmpty')
  const tree = $('#explorerTree')
  const folder = s?.workFolder ?? null
  if (root) {
    root.style.display = folder ? '' : 'none'
    root.title = folder ?? ''
    const name = $('#explorerRootName')
    // row 78: the work folder is an OS path (C:\\Users\\x\\proj on Windows)
    if (name) name.textContent = folder ? (basename(folder.replace(/\\/g, '/').replace(/\/+$/, '')) || folder) : ''
    const ico = $('#explorerRootIco')
    if (ico && !ico.firstChild) ico.innerHTML = fileIconSvg(folderIcon(true), 14)
  }
  if (empty) {
    empty.style.display = folder ? 'none' : 'flex'
    // the project view always has its project's folder; a session inside a
    // project keeps the project's folder, so the button never shows there
    const choose = $<HTMLButtonElement>('#btnExplorerChoose')
    if (choose) choose.disabled = !!hooks?.folderMenu().find((i) => i.action === 'change')?.disabled
  }
  if (tree) tree.style.display = folder ? '' : 'none'
}

function showFolderMenu(anchor: HTMLElement): void {
  const menu = $('#explorerFolderMenu')
  if (!menu || !hooks) return
  for (const item of hooks.folderMenu()) {
    const btn = menu.querySelector(`[data-folder-action="${item.action}"]`) as HTMLButtonElement | null
    if (!btn) continue
    btn.disabled = item.disabled
    btn.title = item.title
    btn.style.opacity = item.disabled ? '.45' : ''
    btn.style.cursor = item.disabled ? 'default' : ''
  }
  const r = anchor.getBoundingClientRect()
  menu.style.left = `${Math.max(4, Math.min(r.right - 190, window.innerWidth - 200))}px`
  menu.style.top = `${Math.max(4, Math.min(r.bottom + 4, window.innerHeight - 120))}px`
  menu.classList.add('open')
  $('#btnExplorerRootMenu')?.setAttribute('aria-expanded', 'true')
}

function hideFolderMenu(): void {
  $('#explorerFolderMenu')?.classList.remove('open')
  $('#btnExplorerRootMenu')?.setAttribute('aria-expanded', 'false')
}

/** True while the shown session is the project view's pseudo session. */
function isProjectView(s: ExplorerSession | null | undefined): boolean {
  return !!s && parseProjectViewSessionId(s.id) !== null
}

export function explorerSyncSession(): void {
  if (!hooks) return
  const s = hooks.getSession()
  // a result of the previous project never opens a path in this one
  if (searchOpen) setExplorerSearch(false)
  explorerSyncSection()
  if (!s || !s.workFolder) {
    // review 1 F4: the leaving session's tabs stay in memory; nothing of
    // them shows for a session without a work folder
    stashLiveTabs()
    tabsLoadedFor = null
    treeFolder = null
    expandedDirs.clear()
    dirEntries.clear()
    gitChanges = new Map()
    agentChanges = new Map()
    treeError = null
    treeNeedsFolder = false
    renderTree()
    return
  }
  if (treeFolder !== s.workFolder) {
    treeFolder = s.workFolder
    // row 45 part 10: the expansion state is remembered per work folder;
    // the first visit starts from the defaults refreshExplorer applies
    loadTreeExpandMemory(s.workFolder)
    dirEntries.clear()
    gitChanges = new Map()
    agentChanges = new Map()
    treeError = null
    treeNeedsFolder = false
    tabsLoadedFor = null
    renderTree()
    void refreshExplorer()
  }
  if (tabsLoadedFor !== s.id && !tabsLoading) {
    tabsLoadPromise = loadTabsForSession(s)
  }
}

/** After an agent run finished (done/error): the row's "auto-refresh
    after an agent run that changed files (the checkpoint list says
    which)". Only the current session's editor reacts; another
    session's tree refreshes when it becomes current. */
export async function explorerAfterRun(sessionId: string, runId: string, runFolder: string | null = null): Promise<void> {
  if (!hooks) return
  const s = hooks.getSession()
  // row 47 integration: the project view on the run's folder re-reads its
  // tree (git letters, run marks); it has no tabs to reload
  const target = afterRunTarget(s, { sessionId, workFolder: runFolder })
  if (target === 'tree') {
    await refreshExplorer()
    return
  }
  if (!s || target !== 'session' || !s.workFolder) return
  // review 1 F3: only THIS run's checkpoint says which open files the
  // agent just changed; the session's colours (git + every earlier run)
  // would flag a dirty tab the run never touched with a false conflict
  let changes: import('../../shared/contracts/types').GitChange[]
  try {
    changes = (await api.explorer.runChanges({ sessionId: s.id, runIds: [runId] })).changes
  } catch {
    return
  }
  if (changes.length === 0) return // the run changed no tracked file
  const changedNow = new Set(changes.map((c) => c.path))
  // the tree re-reads git and every run's checkpoint (refreshExplorer)
  await refreshExplorer()
  if (hooks.getSession()?.id !== s.id) return
  // open tabs on changed files: reload the clean ones, conflict bar on
  // the dirty ones (part 3)
  let touched = false
  for (const tab of tabs) {
    if (!changedNow.has(tab.rel)) continue
    touched = true
    if (tab.dirty) tab.conflict = true
    else await reloadTabFromDisk(tab)
  }
  if (touched) {
    renderTabs()
    renderEditorBody()
    renderConflictBar()
  }
  // row 50 (owner addition 2): the editor opens when the agent edited a
  // file - the run's first changed file that still exists, unless the
  // editor already shows one of the changed files (the reload above
  // refreshed it). A run that only deleted files opens nothing.
  const active = activeTab()
  if (active && changedNow.has(active.rel) && editorShown()) return
  const toOpen = changes.find((c) => c.status !== 'deleted')
  if (toOpen && hooks.getSession()?.id === s.id) await openEditorFile(toOpen.path)
}

/* ---------------- the tree ---------------- */

async function refreshExplorer(): Promise<void> {
  const h = hooks
  if (!h) return
  const s = h.getSession()
  if (!s?.workFolder) return
  const sid = s.id
  await h.flushPersist()
  if (h.getSession()?.id !== sid) return
  let rootRes: { entries: import('../../shared/contracts/types').ExplorerEntry[]; error: string | null; needsFolder?: boolean }
  let git: { available: boolean; changes: import('../../shared/contracts/types').GitChange[] } | null
  let runRes: { changes: import('../../shared/contracts/types').GitChange[] }
  try {
    ;[rootRes, git, runRes] = await Promise.all([
      api.explorer.list({ sessionId: sid, rel: '' }),
      api.explorer.gitStatus({ sessionId: sid }),
      api.explorer.runChanges({ sessionId: sid, runIds: collectRunIds(s), marks: true }),
    ])
  } catch {
    return
  }
  if (h.getSession()?.id !== sid || treeFolder !== s.workFolder) return
  treeError = rootRes.error
  treeNeedsFolder = rootRes.needsFolder === true
  gitChanges = new Map((git?.available ? git.changes : []).map((c) => [c.path, c]))
  // row 47 part 3 (b): in a git repository git is the only source of the
  // letters; the checkpoint marks apply only outside git (main returns none
  // for a repository too, this is the renderer's half of the same rule)
  agentChanges = git?.available ? new Map() : new Map(runRes.changes.map((c) => [c.path, c.status]))
  dirEntries.set('', rootRes.entries)
  // row 45 part 10: the first visit to a work folder expands the root's
  // source folders one level (generated folders stay collapsed and dimmed)
  if (!treeExpandMemory.has(s.workFolder)) {
    const defaults = new Set<string>()
    for (const e of rootRes.entries) {
      if (e.kind === 'dir' && !e.dimmed && SOURCE_FOLDERS.has(e.name)) defaults.add(e.rel)
    }
    treeExpandMemory.set(s.workFolder, defaults)
    for (const d of defaults) expandedDirs.add(d)
  }
  // re-list every expanded folder (one level each, lazily listed before)
  const rels = [...expandedDirs].filter((r) => r !== '')
  await Promise.all(rels.map(async (r) => {
    try {
      const res = await api.explorer.list({ sessionId: sid, rel: r })
      if (h.getSession()?.id !== sid) return
      if (res.error === null) dirEntries.set(r, res.entries)
      else dirEntries.delete(r)
    } catch {
      dirEntries.delete(r)
    }
  }))
  if (h.getSession()?.id !== sid) return
  renderTree()
}

async function toggleExpand(rel: string): Promise<void> {
  if (expandedDirs.has(rel)) {
    expandedDirs.delete(rel)
    rememberExpandChange(rel, false)
    renderTree()
    return
  }
  const h = hooks
  if (!h) return
  const s = h.getSession()
  if (!s?.workFolder) return
  expandedDirs.add(rel)
  rememberExpandChange(rel, true)
  try {
    const res = await api.explorer.list({ sessionId: s.id, rel })
    if (h.getSession()?.id !== s.id) return
    if (res.error === null) {
      dirEntries.set(rel, res.entries)
    } else {
      expandedDirs.delete(rel)
      h.toast(res.error, '!')
    }
  } catch {
    expandedDirs.delete(rel)
  }
  renderTree()
}

/** The deleted files git (or an agent move) reports for a folder: no
    longer on disk, so the listing merges them in, struck through until
    the next refresh (the row's rule). */
function deletedEntriesFor(rel: string): Array<{ name: string; rel: string }> {
  const listed = new Set((dirEntries.get(rel) ?? []).map((e) => e.rel))
  const out: Array<{ name: string; rel: string }> = []
  const seen = new Set<string>()
  const entries: Array<{ path: string; status: import('../../shared/contracts/types').GitChangeStatus }> = [
    ...[...gitChanges.values()].map((c) => ({ path: c.path, status: c.status })),
    ...[...agentChanges.entries()].map(([path, status]) => ({ path, status })),
  ]
  for (const { path, status } of entries) {
    if (status !== 'deleted') continue
    if (seen.has(path)) continue
    if (parentDir(path) !== rel) continue
    if (listed.has(path)) continue
    seen.add(path)
    out.push({ name: basename(path), rel: path })
  }
  return out
}

function renderTree(): void {
  const box = $('#explorerTree')
  if (!box) return
  box.textContent = ''
  const s = hooks?.getSession()
  if (!s?.workFolder) return
  if (treeError) {
    box.appendChild(emptyHint(treeError))
    // row 59 part 2: a folder main never approved: the way out is the picker
    // (the empty state's button, same classes)
    if (treeNeedsFolder) {
      const btn = document.createElement('button')
      btn.className = 'act primary'
      btn.id = 'btnExplorerRechoose'
      btn.type = 'button'
      btn.style.cssText = 'padding:3px 9px;font-size:10.5px;margin-top:8px;display:inline-flex;align-items:center;gap:5px;'
      // owner 2026-12-18: the same open-folder glyph as the empty state's button
      btn.innerHTML = plainIconSvg(folderIcon(true), 12) + 'Choose folder'
      btn.addEventListener('click', () => {
        void (async () => {
          await hooks?.chooseFolderAgain()
          await refreshExplorer()
        })()
      })
      box.appendChild(btn)
    }
    return
  }
  if (!dirEntries.has('')) {
    box.appendChild(emptyHint('Loading...'))
    return
  }
  appendEntries(box, '', 0)
}

function appendEntries(box: HTMLElement, rel: string, depth: number): void {
  for (const entry of dirEntries.get(rel) ?? []) {
    box.appendChild(treeRow(entry.name, entry.rel, entry.kind, !!entry.dimmed, depth, changeFor(entry.rel), false))
    if (entry.kind === 'dir' && expandedDirs.has(entry.rel)) {
      appendEntries(box, entry.rel, depth + 1)
    }
  }
  for (const del of deletedEntriesFor(rel)) {
    box.appendChild(treeRow(del.name, del.rel, 'deleted', false, depth, { path: del.rel, status: 'deleted' }, true))
  }
}

function treeRow(
  name: string,
  rel: string,
  kind: 'dir' | 'file' | 'symlink' | 'deleted',
  dimmed: boolean,
  depth: number,
  change: import('../../shared/contracts/types').GitChange | null,
  deleted: boolean,
): HTMLElement {
  const row = document.createElement('div')
  row.className = 'etree-row'
  if (dimmed) row.classList.add('etree-dim')
  row.style.paddingLeft = `${4 + depth * 12}px`
  row.dataset.rel = rel
  row.dataset.kind = kind
  row.title = rel
  // the chevron (folders only; symlinked folders are never expandable)
  const chev = document.createElement('span')
  chev.className = 'etree-chev'
  if (kind === 'dir') chev.innerHTML = treeChevronSvg(expandedDirs.has(rel))
  row.appendChild(chev)
  const ico = document.createElement('span')
  ico.className = 'etree-ico'
  ico.innerHTML = kind === 'dir'
    ? fileIconSvg(folderIcon(expandedDirs.has(rel)))
    : fileIconSvg(fileIcon(name))
  row.appendChild(ico)
  const nameEl = document.createElement('span')
  nameEl.className = 'etree-name'
  nameEl.textContent = name
  let glyphEl: HTMLElement | null = null
  if (change) {
    // part 6: modified --warn, added/untracked --ok, deleted --bad;
    // a rename colours like a modification
    nameEl.dataset.git = change.status
    const colorVar = change.status === 'deleted' ? '--bad' : change.status === 'added' ? '--ok' : '--warn'
    nameEl.style.color = `var(${colorVar})`
    // row 45 part 10 (owner addition): the VS Code-style status letter,
    // right-aligned on the row (M/U/A/D/R/C with their own colours)
    const glyph = treeStatusGlyph(change)
    if (glyph.letter) {
      glyphEl = document.createElement('span')
      glyphEl.className = 'etree-glyph'
      glyphEl.textContent = glyph.letter
      glyphEl.style.color = `var(${glyph.colorVar})`
    }
  }
  if (deleted) nameEl.classList.add('etree-deleted-name')
  row.appendChild(nameEl)
  if (glyphEl) row.appendChild(glyphEl)
  if (kind === 'dir' && folderHasChanges(rel)) {
    const dot = document.createElement('span')
    dot.className = 'etree-dot'
    dot.title = 'Changed files below'
    // row 45 part 10 (owner addition): the dot takes the colour of the
    // most severe child below, like VS Code
    const sev = folderGlyphColor(rel)
    if (sev) dot.style.background = `var(${sev})`
    row.appendChild(dot)
  }
  return row
}

/* ---------------- the context menu (part 4) ---------------- */

function onTreeContextMenu(ev: MouseEvent, row: HTMLElement): void {
  // row 87 item 7: folders get the menu too (Delete); 'Add to context' stays
  // file-only below. 'deleted' rows are already gone from disk: no menu.
  const kind = row.dataset.kind
  if (kind !== 'file' && kind !== 'dir' && kind !== 'symlink') return
  ev.preventDefault()
  ctxRel = row.dataset.rel ?? null
  const menu = $('#explorerCtxMenu')
  if (!menu || !ctxRel) return
  ctxMenuX = ev.clientX
  ctxMenuY = ev.clientY
  const add = $('#btnCtxAddToContext')
  if (add) add.style.display = kind === 'dir' ? 'none' : ''
  menu.style.left = `${Math.max(4, Math.min(ev.clientX, window.innerWidth - 200))}px`
  menu.style.top = `${Math.max(4, Math.min(ev.clientY, window.innerHeight - 60))}px`
  menu.classList.add('open')
}

function hideContextMenu(): void {
  $('#explorerCtxMenu')?.classList.remove('open')
  ctxRel = null
}

/** Row 87 item 7: the inline confirm of the tree's Delete - it names the
    item ('Move <name> to the Trash?') and sits where the menu was. */
function showDeleteConfirm(rel: string): void {
  const box = $('#explorerDeleteConfirm')
  const text = $('#explorerDeleteText')
  if (!box || !text) return
  ctxDeleteRel = rel
  text.textContent = `Move ${basename(rel)} to the Trash?`
  box.style.left = `${Math.max(4, Math.min(ctxMenuX, window.innerWidth - 260))}px`
  box.style.top = `${Math.max(4, Math.min(ctxMenuY, window.innerHeight - 80))}px`
  box.classList.add('open')
}

function hideDeleteConfirm(): void {
  $('#explorerDeleteConfirm')?.classList.remove('open')
  ctxDeleteRel = null
}

/** Row 87 item 7: the confirmed Delete - main moves the item to the Trash
    (the work folder comes from the persisted session, never a renderer
    path); the tree refreshes and every open tab at or under the deleted
    path closes (relsAtOrUnder, the pure helper in shared/layoutUx.ts). */
async function trashCtxItem(rel: string): Promise<void> {
  const h = hooks
  if (!h) return
  // row 47 part 1: deleting from the project view selects a real session
  // first (the rule attachRelToContext follows)
  if (isProjectView(h.getSession())) h.ensureSession()
  const s = h.getSession()
  if (!s?.workFolder) return
  const closeRels = relsAtOrUnder(tabs.map((t) => t.rel), rel)
  try {
    const res = await api.explorer.trash({ sessionId: s.id, rel })
    if (!res.ok) {
      h.toast(res.error ?? 'The item could not be moved to the Trash.', '!')
      return
    }
    for (const trel of closeRels) closeTab(trel)
    await refreshExplorer()
  } catch {
    h.toast('The item could not be moved to the Trash.', '!')
  }
}

/** Part 4: attach the file to the composer's session exactly as
    '+ Add' does (main.ts owns the file list through the hook). */
function attachRelToContext(rel: string): void {
  const h = hooks
  if (!h) return
  // row 47 part 1: attaching from the project view selects a real session
  if (isProjectView(h.getSession())) h.ensureSession()
  const s = h.getSession()
  if (!s?.workFolder) return
  // row 79 (O10): joined in the folder's own separator style (C:\proj\src\a.ts
  // on Windows, the spelling the paperclip's dialog gives for the same file)
  h.attachFiles([joinWorkRel(s.workFolder, rel)])
}

/* ---------------- tabs (part 2) ---------------- */

function persistTabs(): void {
  const h = hooks
  if (!h) return
  const s = h.getSession()
  if (!s) return
  // row 45 part 4: the SCM diff tabs are transient (the diff is regenerated
  // from git on every click), so they are never persisted
  s.editorTabs = tabs.filter((t) => t.kind !== 'diff').map((t) => t.rel)
  s.editorActive = activeTab()?.kind === 'diff' ? null : activeRel
  h.schedulePersist()
}

/** Row 45 part 4: opens (or replaces) the read-only diff tab of one changed
    file. The SCM panel (sourceControl.ts) calls it after fetching the diff
    text through the 'scm:diff' channel; the body renders it with
    highlight.ts's diff tokens (lang 'diff': dm/dp). */
export async function openScmDiff(key: string, name: string, rel: string, mode: 'staged' | 'unstaged' | 'untracked'): Promise<void> {
  const h = hooks
  if (!h) return
  const s = h.getSession()
  if (!s?.workFolder) return
  if (tabsLoadedFor !== s.id) {
    if (tabsLoading) return
    tabsLoadPromise = loadTabsForSession(s)
    await tabsLoadPromise
    if (h.getSession()?.id !== s.id) return
  }
  let res: import('../../shared/contracts/types').ScmResult
  try {
    res = await api.scm.diff({ sessionId: s.id, rel, mode })
  } catch {
    h.toast('The diff could not be read.', '!')
    return
  }
  if (!res.ok || typeof res.output !== 'string') {
    h.toast(res.error ?? 'The diff could not be read.', '!')
    return
  }
  let tab = tabs.find((t) => t.rel === key)
  if (!tab) {
    tab = { rel: key, name, kind: 'diff', lang: 'diff', baseline: '', dirty: false, diffText: res.output }
    tabs.push(tab)
  } else {
    tab.diffText = res.output
  }
  h.openEditorView()
  activateTab(key)
}

/** Row 48 part 9a: opens (or replaces) the read-only diff tab of one file a
    run changed. The 'Files changed' block calls it; the diff text comes from
    the 'agent:run-diff' channel (the pre-run backup vs the current file);
    the body renders it with highlight.ts's diff tokens (lang 'diff'). The
    tab is transient like the SCM diff tabs (never persisted). */
export async function openRunDiff(runId: string, rel: string): Promise<void> {
  const h = hooks
  if (!h) return
  const s = h.getSession()
  if (!s?.workFolder) return
  if (tabsLoadedFor !== s.id) {
    if (tabsLoading) return
    tabsLoadPromise = loadTabsForSession(s)
    await tabsLoadPromise
    if (h.getSession()?.id !== s.id) return
  }
  // 0.1.3 (owner screenshot, Windows): a PDF the run created opened as an
  // empty diff tab named 'run:run-...'. A binary has no text diff: open the
  // file itself (image or PDF preview) instead.
  if (/\.(pdf|png|jpe?g|gif|webp|bmp|ico|docx|xlsx|pptx|zip|gz|exe|dll|bin)$/i.test(rel)) {
    await openEditorFile(rel)
    return
  }
  const key = `run:${runId}:${rel}`
  let res: { ok: boolean; diff: string | null; error?: string }
  try {
    res = await api.agent.runDiff({ runId, sessionId: s.id, rel })
  } catch {
    h.toast('The diff could not be read.', '!')
    return
  }
  if (!res.ok) {
    h.toast(res.error ?? 'The diff could not be read.', '!')
    return
  }
  let tab = tabs.find((t) => t.rel === key)
  if (!tab) {
    tab = { rel: key, name: basename(rel), kind: 'diff', lang: 'diff', baseline: '', dirty: false, diffText: res.diff ?? '' }
    tabs.push(tab)
  } else {
    tab.diffText = res.diff ?? ''
  }
  h.openEditorView()
  activateTab(key)
}

/** Row 45 part 4: refreshes the tree after a stage/unstage/commit so the
    git colouring follows the index. */
export function refreshExplorerTree(): void {
  void refreshExplorer()
}

function tabFromRead(rel: string, res: import('../../shared/contracts/types').ExplorerReadResult): Tab {
  const base: Tab = { rel, name: basename(rel), kind: 'text', lang: '', baseline: '', dirty: false }
  if (res.kind === 'text') return { ...base, baseline: toLf(res.text), eol: detectLineEnding(res.text), lang: res.lang }
  if (res.kind === 'image') return { ...base, kind: 'image', dataUrl: res.dataUrl }
  if (res.kind === 'pdf') return { ...base, kind: 'pdf', baseline: res.text, textNote: res.textNote, viewUrl: res.viewUrl ?? null }
  if (res.kind === 'document') return { ...base, kind: 'document', baseline: res.text, docFormat: res.format }
  return { ...base, kind: 'notice', notice: res.message }
}

/** Keeps the live tabs (the visible textarea's text included) in memory
    under the session they belong to, and empties the live set. */
function stashLiveTabs(): void {
  const ta = $<HTMLTextAreaElement>('#editorTa')
  const current = activeTab()
  if (ta && current && current.kind === 'text') {
    current.draft = ta.value
    current.dirty = current.draft !== current.baseline
  }
  if (tabsOwner !== null && tabs.length > 0) otherSessionTabs.set(tabsOwner, { tabs, activeRel })
  else if (tabsOwner !== null) otherSessionTabs.delete(tabsOwner)
  tabs = []
  activeRel = null
  tabsOwner = null
  renderAllEditorParts()
}

function renderAllEditorParts(): void {
  renderTabs()
  renderEditorBody()
  renderEditorToolbar()
  renderConflictBar()
  renderGeneratedBar()
}

async function loadTabsForSession(s: ExplorerSession): Promise<void> {
  const h = hooks
  if (!h) return
  tabsLoading = true
  if (tabsOwner !== s.id) stashLiveTabs()
  tabs = []
  activeRel = null
  tabsLoadedFor = s.id
  tabsOwner = s.id
  try {
    // review 1 F4: tabs kept in memory come back as they were (drafts
    // included); the clean ones re-read the disk, which may have changed
    // while the session was in the background
    const kept = otherSessionTabs.get(s.id)
    if (kept) {
      otherSessionTabs.delete(s.id)
      tabs = kept.tabs
      activeRel = kept.activeRel
      for (const tab of tabs) {
        if (!tab.dirty) await reloadTabFromDisk(tab)
      }
      if (h.getSession()?.id !== s.id) return
      renderAllEditorParts()
      return
    }
    const rels = Array.isArray(s.editorTabs)
      ? s.editorTabs.filter((r): r is string => typeof r === 'string' && r !== '')
      : []
    activeRel = typeof s.editorActive === 'string' && rels.includes(s.editorActive)
      ? s.editorActive
      : (rels.length ? rels[0] : null)
    const loaded: Tab[] = []
    for (const rel of rels) {
      try {
        const res = await api.explorer.read({ sessionId: s.id, rel })
        if (res.kind === 'error') continue // the file is gone: the tab drops
        loaded.push(tabFromRead(rel, res))
      } catch {
        // a read that threw drops the tab like a missing file
      }
    }
    loaded.sort((a, b) => rels.indexOf(a.rel) - rels.indexOf(b.rel))
    tabs = loaded
    if (h.getSession()?.id !== s.id) return
    // the tabs persisted with the session come back with it; the view
    // opens at the next file the user opens (a session switch never covers
    // the chat with the editor by itself)
    renderAllEditorParts()
  } finally {
    tabsLoading = false
  }
}

export async function openEditorFile(rel: string): Promise<void> {
  const h = hooks
  if (!h) return
  // row 47 part 1: a file opened from the project view opens in a real
  // session of the project (its newest, or a new one)
  if (isProjectView(h.getSession())) h.ensureSession()
  const s = h.getSession()
  if (!s?.workFolder) return
  // review 1 F4: a click while the session's tabs are being restored
  // waits for them (it was dropped before)
  if (tabsLoading && tabsLoadPromise) await tabsLoadPromise
  if (h.getSession()?.id !== s.id) return
  if (tabsLoadedFor !== s.id) {
    if (tabsLoading) return
    tabsLoadPromise = loadTabsForSession(s)
    await tabsLoadPromise
  }
  let tab = tabs.find((t) => t.rel === rel)
  if (!tab) {
    let res: import('../../shared/contracts/types').ExplorerReadResult
    try {
      res = await api.explorer.read({ sessionId: s.id, rel })
    } catch {
      h.toast('The file could not be read.', '!')
      return
    }
    if (res.kind === 'error') {
      h.toast(res.message, '!')
      return
    }
    tab = tabFromRead(rel, res)
    tabs.push(tab)
    persistTabs()
  }
  h.openEditorView()
  activateTab(rel)
}

/** Keeps the live textarea's value in the tab being left, then moves
    the activation to `rel`. */
function activateTab(rel: string): void {
  const ta = $<HTMLTextAreaElement>('#editorTa')
  const current = activeTab()
  if (ta && current && current.kind === 'text') {
    current.draft = ta.value
    current.dirty = current.draft !== current.baseline
  }
  activeRel = rel
  persistTabs()
  renderTabs()
  renderEditorBody()
  renderEditorToolbar()
  renderConflictBar()
  renderGeneratedBar()
}

function requestCloseTab(rel: string): void {
  const tab = tabs.find((t) => t.rel === rel)
  if (!tab) return
  if (tab.dirty) {
    // the row: a confirm when closing a dirty tab
    pendingCloseRel = rel
    const text = $('#editorDirtyText')
    if (text) text.textContent = `"${tab.name}" has unsaved changes. Closing it discards them.`
    $('#editorDirtyModal')?.classList.add('open')
    return
  }
  closeTab(rel)
}

function closeTab(rel: string): void {
  const idx = tabs.findIndex((t) => t.rel === rel)
  if (idx < 0) return
  tabs.splice(idx, 1)
  // row 87 item 6: the html tab's transient preview id goes with the tab
  const shownPreview = htmlPreviewIds.get(rel)
  if (shownPreview) servedInline.delete(`${shownPreview.id}/1`)
  htmlPreviewIds.delete(rel)
  if (activeRel === rel) {
    activeRel = tabs.length ? tabs[Math.min(idx, tabs.length - 1)].rel : null
  }
  persistTabs()
  if (!tabs.length) {
    closeEditorViewSafe()
    return
  }
  renderTabs()
  renderEditorBody()
  renderEditorToolbar()
  renderConflictBar()
  renderGeneratedBar()
}

function closeEditorViewSafe(): void {
  // the tabs stay persisted with the session; only the view closes
  hooks?.closeEditorView()
}

function renderTabs(): void {
  // row 49 part 12: the tabs live in #editorTabList inside the strip (the
  // strip keeps the action buttons at its right end); flat VS Code-style
  // tabs - icon + name, the active one on the editor background with a thin
  // accent top line, x on hover / active, the dirty dot under the same rule
  // (the .etab CSS in index.html)
  const list = $('#editorTabList')
  if (!list) return
  list.textContent = ''
  for (const tab of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `etab${tab.rel === activeRel ? ' active' : ''}${tab.dirty ? ' dirty' : ''}`
    btn.dataset.rel = tab.rel
    btn.title = tab.rel
    const ico = document.createElement('span')
    ico.className = 'etab-ico'
    ico.innerHTML = fileIconSvg(fileIcon(tab.name), 14)
    const nameEl = document.createElement('span')
    nameEl.className = 'etab-name'
    nameEl.textContent = tab.name
    const dot = document.createElement('span')
    dot.className = 'etab-dot'
    dot.title = 'Unsaved changes'
    const x = document.createElement('span')
    x.className = 'etab-x'
    x.textContent = '\u00d7'
    x.title = 'Close'
    btn.append(ico, nameEl, dot, x)
    list.appendChild(btn)
  }
  // row 87 item 8: when the active tab changes, bring it into view (the
  // nearest-edge rule never scrolls the page itself)
  if (activeRel !== lastTabScrollRel) {
    lastTabScrollRel = activeRel
    list.querySelector('.etab.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }
}

function renderEditorToolbar(): void {
  const tab = activeTab()
  const attach = $<HTMLButtonElement>('#btnEditorAttach')
  if (attach) attach.disabled = !tab
  const undo = $<HTMLButtonElement>('#btnEditorUndo')
  if (undo) undo.style.display = tab?.lastRunId ? '' : 'none'
  // row 49 parts 10/12: the title line and the Wrap toggle are gone; the
  // path breadcrumb under the strip is gone too (owner 2026-12-18)
}

/** row 49 part 10: the wrap state of the editor. Automatic by default:
    wrap ON, OFF only for a minified file (any line over ~2000 characters -
    the row's own rule); the legacy session flag editorWrap === false (row 45
    part 2) still honours an explicit OFF. The hidden Alt+Z toggle sets an
    explicit choice for the current tab (wrapExplicit), in memory only. */
function isMinifiedContent(content: string): boolean {
  return content.split('\n').some((line) => line.length > 2000)
}

function isWrapOn(): boolean {
  const tab = activeTab()
  if (tab?.wrapExplicit !== undefined) return tab.wrapExplicit
  const legacy = hooks?.getSession()?.editorWrap
  if (legacy === false) return false
  return !isMinifiedContent(tab?.draft ?? tab?.baseline ?? '')
}

function toggleWrap(): void {
  // row 49 part 10: the hidden Alt+Z toggle - an explicit per-tab choice,
  // never persisted (tabs come back clean)
  const tab = activeTab()
  if (!tab) return
  tab.wrapExplicit = !isWrapOn()
  renderEditorBody()
}

/** Row 45 part 3: the generated-file notice bar. Shown for a text tab whose
    path lives under a build-output folder or whose content is minified;
    editing stays allowed (the notice never blocks the editor). */
function renderGeneratedBar(): void {
  const bar = $('#editorGenerated')
  if (!bar) return
  const tab = activeTab()
  const show = !!tab && tab.kind === 'text' && shouldShowGeneratedNotice(tab.rel, tab.draft ?? tab.baseline)
  bar.style.display = show ? '' : 'none'
}

function renderConflictBar(): void {
  const bar = $('#editorConflict')
  if (!bar) return
  bar.style.display = activeTab()?.conflict ? '' : 'none'
}

/* ---------------- the editor body ---------------- */

function renderEditorBody(): void {
  const body = $('#editorBody')
  if (!body) return
  body.textContent = ''
  const tab = activeTab()
  if (!tab) {
    body.appendChild(emptyHint('No file open.'))
    return
  }
  if (tab.kind === 'text') {
    // row 87 item 6: an html tab gets the Preview / Code switch (Code is
    // the default view); the preview renders the tab's current text,
    // unsaved edits included
    if (isHtmlPreviewTab(tab.rel)) {
      const showPreview = tab.htmlPreview === true
      body.appendChild(htmlModeBar(tab, showPreview))
      if (showPreview) {
        body.appendChild(htmlPreviewBody(tab))
        return
      }
    }
    buildTextEditor(body, tab)
    return
  }
  if (tab.kind === 'diff') {
    // row 45 part 4: the read-only diff view, highlighted with the
    // highlight.ts diff tokens (lang 'diff': '-' lines dm, '+' lines dp)
    const box = document.createElement('div')
    box.className = 'codebox'
    box.id = 'editorDiffBox'
    box.style.cssText = 'margin:0;flex:1;min-height:0;max-height:none;border-radius:0;'
    renderCodeTokens(box, tab.diffText ?? '', 'diff')
    body.appendChild(box)
    return
  }
  const wrap = document.createElement('div')
  wrap.style.cssText = 'padding:12px 16px;overflow:auto;flex:1;min-height:0;'
  if (tab.kind === 'image') {
    // part 2: images open read-only, the existing preview's rendering
    const img = document.createElement('img')
    img.className = 'preview-img'
    img.src = tab.dataUrl ?? ''
    img.alt = `Preview of ${tab.name}`
    wrap.appendChild(img)
  } else if (tab.kind === 'pdf') {
    // row 77: Chromium's viewer by default; 'Text' shows the extracted text
    // (useful for copying). A tab without a viewer URL shows the text only.
    const showText = tab.pdfText === true || !tab.viewUrl
    if (tab.viewUrl) {
      body.appendChild(pdfModeBar(tab, showText))
      if (!showText) {
        body.appendChild(pdfFrame(tab))
        return
      }
    }
    appendExtractedText(wrap, tab, 'PDF - read-only text preview.')
  } else if (tab.kind === 'document') {
    // row 77 part 3: DOCX/XLSX keep the extracted text, plus a short
    // 'Open in the default app' (main checks the file and the extension)
    const bar = document.createElement('div')
    bar.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:8px;'
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.style.cssText = 'flex:1;min-width:0;'
    hint.textContent = `${(tab.docFormat ?? 'document').toUpperCase()} - read-only text preview.`
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'act'
    open.id = 'btnEditorOpenDefault'
    open.style.cssText = 'padding:3px 9px;font-size:10.5px;flex:none;'
    open.textContent = 'Open in the default app'
    open.addEventListener('click', () => void openTabInDefaultApp(tab))
    bar.append(hint, open)
    wrap.appendChild(bar)
    appendExtractedText(wrap, tab, null)
  } else {
    // binaries and files over 2 MB: a short notice, never the bytes
    wrap.appendChild(emptyHint(tab.notice ?? 'This file cannot be previewed.'))
  }
  body.appendChild(wrap)
}

/** Row 77: the extracted text of a PDF / DOCX / XLSX tab (read-only). */
function appendExtractedText(wrap: HTMLElement, tab: Tab, hintText: string | null): void {
  if (hintText) {
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.textContent = hintText
    hint.style.marginBottom = '8px'
    wrap.appendChild(hint)
  }
  if (!tab.baseline && tab.textNote) {
    wrap.appendChild(emptyHint(tab.textNote))
    return
  }
  const box = document.createElement('div')
  box.className = 'codebox'
  box.id = 'editorExtractedText'
  box.style.cssText = 'margin:0;max-height:none;'
  box.textContent = tab.baseline
  wrap.appendChild(box)
}

/** Row 77: the Preview / Text switch above a PDF tab. */
function pdfModeBar(tab: Tab, showText: boolean): HTMLElement {
  const bar = document.createElement('div')
  bar.style.cssText = 'display:flex;align-items:center;gap:6px;padding:6px 12px;flex:none;'
  const mk = (label: string, text: boolean, ico = ''): HTMLButtonElement => {
    const b = document.createElement('button')
    b.type = 'button'
    // owner 2026-12-18: the glyph rides on a CSS mask class (index.html),
    // the same set the artifact buttons use
    b.className = (showText === text ? 'act primary' : 'act') + (ico ? ` act-ico-${ico}` : '')
    b.id = text ? 'btnPdfText' : 'btnPdfPreview'
    b.style.cssText = 'padding:3px 9px;font-size:10.5px;'
    b.textContent = label
    b.setAttribute('aria-pressed', String(showText === text))
    b.addEventListener('click', () => {
      if (tab.pdfText === text) return
      tab.pdfText = text
      renderEditorBody()
    })
    return b
  }
  bar.append(mk('Preview', false, 'eye'), mk('Text', true))
  return bar
}

/** Row 77: the viewer frame. The PDF comes from main's read-only purr-pdf:
    protocol (scoped to the session's work folder); the main CSP allows
    exactly that frame source. No `sandbox` attribute: Chromium refuses to
    run its PDF viewer in a sandboxed iframe (verified on Electron 45.7.0,
    REPORT.md); the frame is cross-origin to the app page and runs in its
    own renderer process, and the main window's navigation guard keeps it
    on purr-pdf: and the viewer. */
function pdfFrame(tab: Tab): HTMLIFrameElement {
  const frame = document.createElement('iframe')
  frame.id = 'editorPdfFrame'
  frame.title = `PDF preview of ${tab.name}`
  frame.style.cssText = 'flex:1;min-height:0;width:100%;border:0;display:block;background:var(--surface);'
  frame.referrerPolicy = 'no-referrer'
  frame.src = tab.viewUrl ?? 'about:blank'
  return frame
}

/** Row 87 item 6: the Preview / Code switch above an html tab, built like
    the PDF's (pdfModeBar): the same .act buttons, the same frozen classes.
    Code is the default view; the switch is in memory only (tab.htmlPreview). */
function htmlModeBar(tab: Tab, showPreview: boolean): HTMLElement {
  const bar = document.createElement('div')
  // owner 2026-12-18: the two buttons float at the top right over the code
  // (and the preview), in a soft cluster with a shadow so they read on any
  // line colour; #editorBody is position:relative for the anchor
  bar.style.cssText = 'position:absolute;top:10px;right:14px;z-index:3;display:flex;align-items:center;gap:6px;background:var(--surface-2);padding:4px;border-radius:10px;box-shadow:0 4px 14px rgba(0,0,0,.35);'
  const mk = (label: string, preview: boolean, ico = ''): HTMLButtonElement => {
    const b = document.createElement('button')
    b.type = 'button'
    // owner 2026-12-18: same glyph set as the artifact buttons
    b.className = (showPreview === preview ? 'act primary' : 'act') + (ico ? ` act-ico-${ico}` : '')
    b.id = preview ? 'btnHtmlPreview' : 'btnHtmlCode'
    b.style.cssText = 'padding:3px 9px;font-size:10.5px;'
    b.textContent = label
    b.setAttribute('aria-pressed', String(showPreview === preview))
    b.addEventListener('click', () => {
      if (tab.htmlPreview === preview) return
      tab.htmlPreview = preview
      renderEditorBody()
    })
    return b
  }
  bar.append(mk('Code', false, 'code'), mk('Preview', true, 'eye'))
  return bar
}

/** Row 87 item 6: the html preview body - the tab's current text (unsaved
    edits included) in a sandboxed iframe (sandbox allow-scripts), served
    through the canvas's serving path (servedInline + serveArtifacts -> the
    purr-artifact: protocol, so the same CSP, network and navigation guards
    apply as the chat's html previews, row 24/42). Under the frame: the
    linked-files note and 'Open in browser' (explorer:open-default; main
    checks the extension and the containment). */
function htmlPreviewBody(tab: Tab): HTMLElement {
  const wrap = document.createElement('div')
  wrap.style.cssText = 'padding:0 12px 12px;overflow:auto;flex:1;min-height:0;display:flex;flex-direction:column;gap:6px;'
  const frame = document.createElement('iframe')
  frame.id = 'editorHtmlFrame'
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.title = `Preview of ${tab.name}`
  // owner 2026-12-18: no border on the preview frame - the zone and the
  // frame tone delimit it; the rounded corners stay
  frame.style.cssText = 'flex:1;min-height:0;width:100%;border:0;border-radius:8px;background:var(--surface);'
  frame.dataset.artifactFrame = '1'
  wrap.appendChild(frame)
  const bar = document.createElement('div')
  bar.style.cssText = 'display:flex;align-items:center;gap:8px;flex:none;'
  const hint = document.createElement('div')
  hint.className = 'empty-hint'
  hint.style.cssText = 'flex:1;min-width:0;'
  hint.textContent = 'Linked files (CSS, JS, images) do not load in this preview.'
  const open = document.createElement('button')
  open.type = 'button'
  open.className = 'act'
  open.id = 'btnEditorOpenBrowser'
  open.style.cssText = 'padding:3px 9px;font-size:10.5px;flex:none;'
  open.textContent = 'Open in browser'
  open.addEventListener('click', () => void openTabInDefaultApp(tab))
  bar.append(hint, open)
  wrap.appendChild(bar)
  const sessionId = hooks?.getSession()?.id ?? null
  if (!sessionId) {
    frame.remove()
    wrap.appendChild(emptyHint('The preview needs the session.'))
    return wrap
  }
  const content = tab.draft ?? tab.baseline
  const next = htmlPreviewServeId(htmlPreviewIds.get(tab.rel), content, newArtifactId)
  if (next.dropId !== null) servedInline.delete(`${next.dropId}/1`)
  htmlPreviewIds.set(tab.rel, { id: next.id, content })
  const id = next.id
  const key = `${id}/1`
  servedInline.delete(key)
  servedInline.set(key, { id, n: 1, content })
  void (async () => {
    try {
      await serveArtifacts(sessionId)
    } catch (err) {
      frame.remove()
      wrap.appendChild(emptyHint(`Could not register the preview for serving: ${err instanceof Error ? err.message : String(err)}`))
      return
    }
    if (!document.body.contains(frame)) return // the editor re-rendered meanwhile
    frame.src = `purr-artifact://${id}/1`
  })()
  return wrap
}

/** Row 77 part 3: a DOCX/XLSX/HTML in the system's default app. */
async function openTabInDefaultApp(tab: Tab): Promise<void> {
  const h = hooks
  const s = h?.getSession()
  if (!h || !s) return
  try {
    const res = await api.explorer.openDefault({ sessionId: s.id, rel: tab.rel })
    if (!res.ok) h.toast(res.error ?? 'The file could not be opened.', '!')
  } catch {
    h.toast('The file could not be opened.', '!')
  }
}

function buildTextEditor(body: HTMLElement, tab: Tab): void {
  const wrap = document.createElement('div')
  wrap.className = 'eeditor'
  // row 45 part 2: with wrap on, both layers wrap at the editor width
  const wrapOn = isWrapOn()
  if (wrapOn) wrap.classList.add('ewrap')
  const gutter = document.createElement('div')
  gutter.className = 'egutter'
  const gutterInner = document.createElement('div')
  gutterInner.className = 'egutter-inner'
  gutterInner.id = 'editorGutterInner'
  gutter.appendChild(gutterInner)
  const scroll = document.createElement('div')
  scroll.className = 'escroll'
  // the highlighted pre keeps the .codebox class so highlight.ts's
  // frozen token colours (.codebox [data-t=...]) apply to it
  const pre = document.createElement('pre')
  pre.className = 'codebox epre'
  pre.id = 'editorPre'
  pre.setAttribute('aria-hidden', 'true')
  const ta = document.createElement('textarea')
  ta.id = 'editorTa'
  ta.className = 'eta'
  ta.spellcheck = false
  ta.setAttribute('wrap', wrapOn ? 'soft' : 'off')
  ta.setAttribute('aria-label', `Editor for ${tab.name}`)
  scroll.append(pre, ta)
  wrap.append(gutter, scroll)
  body.appendChild(wrap)

  const value = tab.draft ?? tab.baseline
  ta.value = value
  renderCodeTokens(pre, value, tab.lang)
  updateGutter(value)
  syncEditorScroll()
  // review 1 F4: the textarea's scrollbars change its content box (and with
  // wrap on, where lines break) - a resize re-measures the layer insets and
  // the wrapped gutter
  editorResizeObs?.disconnect()
  editorResizeObs = new ResizeObserver(() => {
    if (!ta.isConnected) { editorResizeObs?.disconnect(); return }
    if (isWrapOn()) updateGutter(ta.value)
    syncEditorScroll()
  })
  editorResizeObs.observe(ta)

  ta.addEventListener('input', () => {
    tab.draft = ta.value
    tab.dirty = ta.value !== tab.baseline
    renderTabs()
    scheduleHighlight()
  })
  ta.addEventListener('scroll', syncEditorScroll)
  ta.addEventListener('keydown', (ev) => {
    // row 45 part 2: Alt+Z toggles the word wrap (VS Code's shortcut)
    // row 78: on macOS Option+Z types a character (ev.key is not 'z'); ev.code
    // names the physical key on every OS
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.key.toLowerCase() === 'z' || ev.code === 'KeyZ')) {
      ev.preventDefault()
      toggleWrap()
      return
    }
    if (ev.key === 'Tab' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      // the row: Tab inserts spaces (VS Code's default tab size)
      ev.preventDefault()
      ta.setRangeText(' '.repeat(EDITOR_TAB_SPACES), ta.selectionStart, ta.selectionEnd, 'end')
      tab.draft = ta.value
      tab.dirty = ta.value !== tab.baseline
      renderTabs()
      scheduleHighlight()
      return
    }
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
      const k = ev.key.toLowerCase()
      if (k === 's') {
        ev.preventDefault()
        void saveActiveTab()
        return
      }
      if (k === 'f') {
        ev.preventDefault()
        // owner 2026-12-18: the shortcut toggles, a second press closes the bar
        toggleFindBar(!isFindBarOpen())
        return
      }
      if (k === 'g') {
        ev.preventDefault()
        // owner 2026-12-18: Ctrl/Cmd+G jumps to a line number
        toggleGoBar(!isGoBarOpen())
        return
      }
    }
    if (ev.key === 'Escape' && isFindBarOpen()) {
      ev.preventDefault()
      ev.stopPropagation()
      toggleFindBar(false)
    }
  })
}

let editorResizeObs: ResizeObserver | null = null

function syncEditorScroll(): void {
  const ta = $<HTMLTextAreaElement>('#editorTa')
  const pre = $('#editorPre')
  const gutterInner = $('#editorGutterInner')
  if (!ta) return
  if (pre) {
    // review 1 F4: the highlight layer (overflow hidden) has no scrollbars,
    // the textarea has them: pad the layer by the textarea's scrollbar sizes
    // so both lay their text out in the SAME content box - with wrap on the
    // lines break at the same column, and at the end of a scroll both can
    // reach the same last line (the .epre/.eta padding is 12px)
    const sbW = Math.max(0, ta.offsetWidth - ta.clientWidth)
    const sbH = Math.max(0, ta.offsetHeight - ta.clientHeight)
    // a text ending in a newline gives the textarea one more (empty) line
    // box the <pre> does not draw: that line's height goes into the padding
    // too, or the layer stops one line short at the end of a scroll
    const tail = ta.value.endsWith('\n') ? (parseFloat(getComputedStyle(ta).lineHeight) || 0) : 0
    const pr = `${12 + sbW}px`
    const pb = `${12 + sbH + tail}px`
    if (pre.style.paddingRight !== pr) pre.style.paddingRight = pr
    if (pre.style.paddingBottom !== pb) pre.style.paddingBottom = pb
    pre.scrollTop = ta.scrollTop
    pre.scrollLeft = ta.scrollLeft
  }
  if (gutterInner) gutterInner.style.transform = `translateY(${-ta.scrollTop}px)`
}

function scheduleHighlight(): void {
  if (highlightTimer !== null) window.clearTimeout(highlightTimer)
  highlightTimer = window.setTimeout(() => {
    highlightTimer = null
    const tab = activeTab()
    const pre = $('#editorPre')
    const ta = $<HTMLTextAreaElement>('#editorTa')
    if (!tab || tab.kind !== 'text' || !pre || !ta) return
    renderCodeTokens(pre, ta.value, tab.lang)
    updateGutter(ta.value)
    syncEditorScroll()
    renderGeneratedBar()
  }, 120)
}

function updateGutter(value: string): void {
  const gutterInner = $('#editorGutterInner')
  if (!gutterInner) return
  const lines = value.split('\n')
  // row 45 part 1 (VS Code): a file ending in a newline does not add a
  // phantom empty line to the gutter - 'a\n' is one line, 'a\n\n' is two
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  if (!isWrapOn()) {
    const nums: string[] = []
    for (let i = 1; i <= lines.length; i++) nums.push(String(i))
    gutterInner.textContent = nums.join('\n')
    return
  }
  // row 45 part 2: with wrap on, one number per LOGICAL line, each div as
  // tall as the visual lines its text takes (the number stays on the
  // logical line it counts, like VS Code's wrapped gutter). Review 1 F4:
  // the heights are MEASURED in a hidden mirror that lays the lines out like
  // the textarea (same font, width, pre-wrap + break-word) - a character
  // count misses the word breaks and the numbers drifted off their lines
  const ta = $<HTMLTextAreaElement>('#editorTa')
  const heights = ta ? measureWrappedLineHeights(ta, lines) : null
  gutterInner.textContent = ''
  lines.forEach((_line, i) => {
    const div = document.createElement('div')
    div.textContent = String(i + 1)
    if (heights) div.style.height = `${heights[i]}px`
    gutterInner.appendChild(div)
  })
}

/** Review 1 F4: the rendered height of every logical line when the
    textarea wraps: a hidden mirror with the textarea's font, line height,
    tab size and content width (its client width minus the 12px padding on
    each side), one block per line. Null when the textarea is not laid out
    (hidden): the ResizeObserver re-runs the gutter once it is. */
function measureWrappedLineHeights(ta: HTMLTextAreaElement, lines: string[]): number[] | null {
  const width = ta.clientWidth - 24
  if (width <= 0) return null
  const cs = getComputedStyle(ta)
  const mirror = document.createElement('div')
  mirror.setAttribute('aria-hidden', 'true')
  mirror.style.cssText = `position:absolute;left:-100000px;top:0;visibility:hidden;width:${width}px;` +
    `font-family:${cs.fontFamily};font-size:${cs.fontSize};font-weight:${cs.fontWeight};line-height:${cs.lineHeight};` +
    `letter-spacing:${cs.letterSpacing};tab-size:${cs.tabSize};white-space:pre-wrap;overflow-wrap:break-word;word-break:${cs.wordBreak};`
  for (const line of lines) {
    const d = document.createElement('div')
    // an empty line still takes one line box
    d.textContent = line === '' ? ' ' : line
    mirror.appendChild(d)
  }
  document.body.appendChild(mirror)
  const out: number[] = []
  for (const d of mirror.children) out.push((d as HTMLElement).getBoundingClientRect().height)
  mirror.remove()
  return out
}

/* ---------------- save + undo (part 3) ---------------- */

async function saveActiveTab(): Promise<void> {
  const h = hooks
  if (!h) return
  const s = h.getSession()
  const tab = activeTab()
  const ta = $<HTMLTextAreaElement>('#editorTa')
  if (!s || !tab || tab.kind !== 'text' || !ta) return
  const content = ta.value
  let res: import('../../shared/contracts/types').ExplorerSaveResult
  try {
    // row 79 (O2): the textarea holds LF; the file gets its own ending back
    res = await api.explorer.save({ sessionId: s.id, rel: tab.rel, content: withLineEnding(content, tab.eol ?? '\n') })
  } catch {
    h.toast('The save failed.', '!')
    return
  }
  if (!res.ok) {
    h.toast(res.error ?? 'The save failed.', '!')
    return
  }
  tab.baseline = content
  // review 1 F7: text typed while the save was on its way is not saved:
  // the tab stays dirty with it
  const live = activeRel === tab.rel ? $<HTMLTextAreaElement>('#editorTa')?.value : tab.draft
  tab.dirty = typeof live === 'string' && live !== content
  tab.draft = tab.dirty ? live : undefined
  tab.lastRunId = res.runId ?? null
  tab.conflict = false
  h.toast(res.warning ? `${tab.name} saved. ${res.warning}` : `${tab.name} saved`, res.warning ? '!' : undefined)
  h.schedulePersist()
  renderTabs()
  renderEditorToolbar()
  renderConflictBar()
  void refreshExplorer() // the git colouring may have changed
}

/** The editor's Undo affordance: the save recorded a checkpoint
    (part 3), so the session's existing undo (agent:undo) covers it. */
async function undoActiveSave(): Promise<void> {
  const h = hooks
  if (!h) return
  const s = h.getSession()
  const tab = activeTab()
  if (!s || !tab?.lastRunId) return
  let res: import('../../shared/contracts/agent').UndoResult
  try {
    res = await api.agent.undo({ runId: tab.lastRunId, sessionId: s.id })
  } catch {
    h.toast('Could not undo the save.', '!')
    return
  }
  if (!res.ok) {
    h.toast(res.error ?? 'Could not undo the save.', '!')
    return
  }
  h.toast(res.restored > 0
    ? `Undid ${res.restored} change${res.restored === 1 ? '' : 's'}`
    : 'Nothing to undo')
  tab.lastRunId = null
  await reloadTabFromDisk(tab)
  renderTabs()
  renderEditorBody()
  renderEditorToolbar()
  renderConflictBar()
  void refreshExplorer()
}

async function reloadTabFromDisk(tab: Tab): Promise<void> {
  const h = hooks
  if (!h) return
  const s = h.getSession()
  if (!s?.workFolder) return
  try {
    const res = await api.explorer.read({ sessionId: s.id, rel: tab.rel })
    if (h.getSession()?.id !== s.id) return
    if (res.kind === 'error') {
      tab.kind = 'notice'
      tab.notice = res.message
      tab.dirty = false
      tab.draft = undefined
      tab.conflict = false
      return
    }
    const fresh = tabFromRead(tab.rel, res)
    tab.kind = fresh.kind
    tab.lang = fresh.lang
    tab.baseline = fresh.baseline
    tab.eol = fresh.eol
    tab.dataUrl = fresh.dataUrl
    tab.notice = fresh.notice
    tab.viewUrl = fresh.viewUrl
    tab.textNote = fresh.textNote
    tab.docFormat = fresh.docFormat
    tab.draft = undefined
    tab.dirty = false
    tab.conflict = false
  } catch {
    // a failed reload keeps the tab as it is; the next refresh retries
  }
}

/** The conflict bar's two buttons (part 3): Reload takes the disk
    version (the unsaved edits go), Keep mine keeps the editor's
    content and its dirty state. */
async function resolveConflict(choice: 'reload' | 'keep'): Promise<void> {
  const tab = activeTab()
  if (!tab?.conflict) return
  if (choice === 'reload') {
    await reloadTabFromDisk(tab)
  } else {
    tab.conflict = false
  }
  renderTabs()
  renderEditorBody()
  renderConflictBar()
}

/* ---------------- find in file (part 2) ---------------- */

function isFindBarOpen(): boolean {
  const bar = $('#editorFind')
  return !!bar && bar.style.display !== 'none'
}

function toggleFindBar(open: boolean): void {
  const bar = $('#editorFind')
  if (!bar) return
  bar.style.display = open ? '' : 'none'
  if (!open) {
    const count = $('#editorFindCount')
    if (count) count.textContent = ''
    $<HTMLTextAreaElement>('#editorTa')?.focus()
    return
  }
  const input = $<HTMLInputElement>('#editorFindInput')
  const ta = $<HTMLTextAreaElement>('#editorTa')
  if (input && ta) {
    const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd)
    if (sel && !sel.includes('\n')) input.value = sel
    input.focus()
    input.select()
  }
}

function isGoBarOpen(): boolean {
  const bar = $('#editorGo')
  return !!bar && bar.style.display !== 'none'
}

function toggleGoBar(open: boolean): void {
  const bar = $('#editorGo')
  if (!bar) return
  bar.style.display = open ? '' : 'none'
  if (!open) {
    const hint = $('#editorGoHint')
    if (hint) hint.textContent = ''
    $<HTMLTextAreaElement>('#editorTa')?.focus()
    return
  }
  const input = $<HTMLInputElement>('#editorGoInput')
  if (input) {
    input.value = ''
    input.focus()
  }
}

/** The top of the text at `offset` inside the textarea's content, measured on
    a hidden copy laid out like it: with wrap on, a logical line can take many
    visual rows, so line number x line height lands far above the target. */
function textTopAt(ta: HTMLTextAreaElement, offset: number): number {
  const cs = getComputedStyle(ta)
  const lh = parseFloat(cs.lineHeight) || 17
  if (cs.whiteSpace === 'pre' || ta.getAttribute('wrap') === 'off') {
    return (ta.value.slice(0, offset).split('\n').length - 1) * lh
  }
  const m = document.createElement('div')
  const st = m.style
  for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'letterSpacing', 'lineHeight', 'tabSize', 'paddingLeft', 'paddingRight', 'wordBreak', 'overflowWrap'] as const) st[k] = cs[k]
  st.whiteSpace = 'pre-wrap'
  st.boxSizing = 'border-box'
  st.width = `${ta.clientWidth}px`
  st.position = 'absolute'
  st.visibility = 'hidden'
  st.left = '-100000px'
  st.top = '0'
  m.textContent = ta.value.slice(0, offset)
  const mark = document.createElement('span')
  mark.textContent = '\u200b'
  m.appendChild(mark)
  document.body.appendChild(m)
  const top = mark.offsetTop
  m.remove()
  return top
}

// owner 2026-12-18: Ctrl/Cmd+G jumps to a line: the number clamps to the file,
// the line is selected and scrolled into view; a bad input keeps the bar open
// with a hint instead of jumping somewhere wrong
function goToLine(): void {
  const ta = $<HTMLTextAreaElement>('#editorTa')
  const input = $<HTMLInputElement>('#editorGoInput')
  const hint = $('#editorGoHint')
  if (!ta || !input) return
  const lines = ta.value.split('\n').length
  const target = parseLineNumber(input.value, lines)
  if (target === null) {
    if (hint) hint.textContent = 'Enter a line number'
    return
  }
  const offset = lineStartOffset(ta.value, target)
  ta.setSelectionRange(offset, offset + lineLength(ta.value, target))
  if (hint) hint.textContent = ''
  toggleGoBar(false)
  ta.focus()
  ta.scrollTop = Math.max(0, textTopAt(ta, offset) - ta.clientHeight / 3)
  syncEditorScroll()
}

function findInFile(dir: 1 | -1): void {
  const ta = $<HTMLTextAreaElement>('#editorTa')
  const input = $<HTMLInputElement>('#editorFindInput')
  const count = $('#editorFindCount')
  if (!ta || !input) return
  const q = input.value
  if (!q) {
    if (count) count.textContent = ''
    return
  }
  const value = ta.value
  // owner 2026-12-18: case-insensitive, every match listed once (the owner
  // searched 'germania' for the 'Germania' in a file and got 'No matches')
  const matches = findMatches(value, q)
  if (count) {
    count.textContent = matches.length === 0 ? 'No matches' : `${matches.length} match${matches.length === 1 ? '' : 'es'}`
  }
  if (matches.length === 0) return
  const pick = dir === 1
    ? matches.find((m) => m.start >= ta.selectionEnd) ?? matches[0] // wrap around
    : (() => {
        const before = matches.filter((m) => m.start < ta.selectionStart)
        return before.length ? before[before.length - 1] : matches[matches.length - 1]
      })()
  ta.focus()
  ta.setSelectionRange(pick.start, pick.end)
  // scroll the match towards the middle of the view
  ta.scrollTop = Math.max(0, textTopAt(ta, pick.start) - ta.clientHeight / 2)
  syncEditorScroll()
}