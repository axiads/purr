/* canvas: the canvas view state, the right panel's view switch, the
   Artifacts list and the Code/Preview render of a version */
import type { Artifact, ArtifactVersion } from '../../../../../shared/artifacts'
import { $$, $, applySplitLayout, syncRightPanelVisibility } from '../../../shell'
import { canvasExpanded, setCanvasExpanded, applyCanvasFill, applyCanvasViewport } from './viewport'
import { explorerSyncSection, scmSyncSection, cur, projectViewId } from '../../workspace'
import { renderHtmlCanvasPreview } from './serve'
import { fileIconSvg, fileIcon } from '../../../fileIcons'
import { renderCodeTokens } from '../../../highlight'
import { sanitizeSvg, parseSanitizedSvg, renderRichInto } from '../../../richRender'
/* ---------------- canvas (row 24, §2.3) ---------------- */

/** The right panel's second view: which artifact, which version, which mode.
    Renderer-only UI state: the artifacts themselves live on the session
    (persisted with it), this never does. */
interface CanvasState {
  artifact: Artifact
  versionIdx: number
  mode: 'code' | 'preview'
}
export let canvasState: CanvasState | null = null

/** Owner 2026-12-19: rows the canvas's list carries after the artifacts
    (the controller adds the files this chat's runs wrote); returns how many
    it added. The list stays above the canvas body, so an open file always
    has the way back to the others. Set once. */
let canvasExtraRows: ((list: HTMLElement) => number) | null = null
export function setCanvasExtraRows(fn: (list: HTMLElement) => number): void {
  canvasExtraRows = fn
}
export let canvasViewOpen = false

/** Shows the canvas section and hides the normal right-panel sections;
    'normal' does the opposite. The canvas section is the panel's first
    child; on narrow screens the panel itself opens with it. Row 43: the
    editor section is a view like the canvas, and the explorer section
    keeps its own work-folder rule (explorerSyncSection). */
export function setRightView(mode: 'normal' | 'canvas' | 'editor'): void {
  // row 47 part 4: the editor lives in the main area beside the chat, so it
  // is no longer a right-panel view: 'editor' keeps the panel's normal
  // sections (the Explorer among them) and only closes the canvas view
  const viewId = mode === 'canvas' ? 'canvasSection' : null
  const sections = $$('#rightPanel > .r-section').filter((el) => el.id !== 'canvasSection')
  const canvasSec = $('#canvasSection')
  canvasViewOpen = mode === 'canvas'
  if (!canvasViewOpen && canvasExpanded) setCanvasExpanded(false)
  for (const el of sections) el.style.display = viewId ? 'none' : ''
  canvasSec.style.display = mode === 'canvas' ? '' : 'none'
  // owner 2026-12-17: while the canvas fills the panel the Explorer /
  // Trajectory tab bar hides (it would push the canvas past the panel's
  // height, a scrollbar), and the canvas shows whichever tab was on
  $('#rightPanel').classList.toggle('canvas-on', mode === 'canvas')
  if (viewId && window.innerWidth <= 1150) $('#rightPanel').classList.add('open')
  // row 34 (A1): the canvas view fills the panel's remaining height; the
  // preview frame (row 58 part 3: always the panel width) refills the body
  applyCanvasFill()
  applySplitLayout()
  if (mode === 'canvas') applyCanvasViewport()
  // review 1 F2: the right panel's Artifacts section shows in the normal view
  renderArtifactsList()
  // row 43: the explorer section re-applies its work-folder rule (a view
  // hides it, the normal view shows it back when there is a work folder)
  explorerSyncSection()
  // owner 2026-12-19: opening or closing the canvas is what earns the right
  // panel its space in a folder-less chat
  syncRightPanelVisibility()
  // row 45 part 4: the source-control panel re-applies its git-repo rule
  scmSyncSection()
}

export function currentCanvasVersion(): ArtifactVersion | null {
  if (!canvasState) return null
  return canvasState.artifact.versions[canvasState.versionIdx] ?? null
}

/** slug-vN.ext for the title; built once at save time, never a storage key
    (the artifact keeps its 'art-' + uuid id whatever the title says) */
export function artifactFileName(a: Artifact, v: ArtifactVersion): string {
  const ext = a.kind === 'html' ? 'html' : a.kind === 'svg' ? 'svg' : a.kind === 'markdown' ? 'md' : (a.lang || 'txt')
  const slug = a.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'artifact'
  return `${slug}-v${v.n}.${ext}`
}

export function openCanvas(artifact: Artifact): void {
  canvasState = {
    artifact,
    versionIdx: Math.max(0, artifact.versions.length - 1),
    mode: artifact.kind === 'code' ? 'code' : 'preview',
  }
  setRightView('canvas')
  renderCanvas()
}

/** Close leaves the canvas view; the Canvas button reopens an empty view
    until a card is opened again. */
export function closeCanvasView(): void {
  canvasState = null
  if (canvasExpanded) setCanvasExpanded(false)
  setRightView('normal')
}

/** row 42 part 10: the right panel's artifacts list for the session (name,
    kind, version); a click opens the artifact in the canvas. Frozen classes
    only: the .result-actions row (#canvasArtifacts) with .act buttons. */
export function renderArtifactsList(): void {
  // owner 2026-12-16: the project view (a project picked, no session) lists
  // no artifacts; it never shows the previously selected session's ones
  const arts = projectViewId !== null ? [] : cur()?.artifacts ?? []
  // review 1 F2: the right panel's own section (normal view) and the copy
  // above the canvas body (canvas view) list the same artifacts
  const sec = $('#artifactsSection')
  if (sec) sec.style.display = !canvasViewOpen && arts.length > 0 ? '' : 'none'
  for (const sel of ['#artifactsList', '#canvasArtifacts']) {
    const list = $(sel)
    if (!list) continue
    list.textContent = ''
    fillArtifactsList(list, arts)
    if (sel === '#canvasArtifacts') {
      const extra = projectViewId !== null ? 0 : canvasExtraRows?.(list) ?? 0
      list.style.display = arts.length + extra > 0 ? 'flex' : 'none'
    }
  }
}

function fillArtifactsList(list: HTMLElement, arts: Artifact[]): void {
  // row 45 part 7: one artifact per ROW (like the Explorer rows), newest
  // first; the artifact the canvas shows is highlighted
  const sorted = [...arts].sort((a, b) => {
    const av = a.versions[a.versions.length - 1]?.createdAt ?? 0
    const bv = b.versions[b.versions.length - 1]?.createdAt ?? 0
    return bv - av
  })
  for (const a of sorted) {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = `arow${canvasState?.artifact?.id === a.id ? ' active' : ''}`
    row.title = a.title // the full name; the row shows the truncated one
    const ico = document.createElement('span')
    ico.className = 'a-ico'
    ico.innerHTML = artifactKindIconSvg(a)
    const name = document.createElement('span')
    name.className = 'a-name'
    name.textContent = a.title
    const meta = document.createElement('span')
    meta.className = 'a-meta'
    const v = a.versions[a.versions.length - 1]
    meta.textContent = `${a.kind === 'code' && a.lang ? `code:${a.lang}` : a.kind} v${v?.n ?? 0}/${a.versions.length}`
    row.append(ico, name, meta)
    row.addEventListener('click', () => openCanvas(a))
    list.appendChild(row)
  }
}

/** Row 45 part 7: the row's kind icon - fileIcons for code:<lang> (a
    representative name per language), the picture glyph for svg and the
    '<>' tags glyph for html. */
function artifactKindIconSvg(a: Artifact): string {
  if (a.kind === 'code') return fileIconSvg(fileIcon(`artifact.${a.lang || 'txt'}`), 14)
  if (a.kind === 'svg') return fileIconSvg({ family: 'picture', colorVar: '--ok' }, 14)
  if (a.kind === 'html') return fileIconSvg(fileIcon('artifact.html'), 14)
  return fileIconSvg(fileIcon('artifact.md'), 14)
}

function canvasCodebox(body: HTMLElement, text: string, lang?: string): void {
  const box = document.createElement('div')
  box.className = 'codebox'
  // row 35: the Code view highlights with the artifact's language (spans with
  // data-t, textContent only); Download/Save/Copy keep using v.content raw.
  renderCodeTokens(box, text, lang)
  // row 34 (A5): the code view uses the canvas's full height with its own
  // scroll (the .codebox base caps at 260px and carries a 12px margin)
  box.style.flex = '1'
  box.style.minHeight = '0'
  box.style.maxHeight = 'none'
  box.style.marginBottom = '0'
  body.appendChild(box)
}

export function renderCanvas(): void {
  const titleEl = $('#canvasTitleText')
  const verLabel = $('#canvasVersionLabel')
  const prevBtn = $<HTMLButtonElement>('#canvasPrevBtn')
  const nextBtn = $<HTMLButtonElement>('#canvasNextBtn')
  const codeBtn = $<HTMLButtonElement>('#canvasCodeBtn')
  const previewBtn = $<HTMLButtonElement>('#canvasPreviewBtn')
  const copyBtn = $<HTMLButtonElement>('#canvasCopyBtn')
  const downloadBtn = $<HTMLButtonElement>('#canvasDownloadBtn')
  const saveBtn = $<HTMLButtonElement>('#canvasSaveBtn')
  const body = $('#canvasBody')
  const st = canvasState
  // row 42 part 10: the artifacts list stays current on every canvas render
  // (an artifact open, none open, the empty hint beside it)
  renderArtifactsList()
  if (!st || !st.artifact.versions.length) {
    titleEl.textContent = 'Canvas'
    verLabel.textContent = ''
    prevBtn.disabled = true
    nextBtn.disabled = true
    codeBtn.disabled = true
    previewBtn.disabled = true
    copyBtn.disabled = true
    downloadBtn.disabled = true
    saveBtn.disabled = true
    body.textContent = ''
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.textContent = 'Nothing open yet. Drawings, pages and files from this chat open here.'
    body.appendChild(hint)
    applyCanvasViewport()
    return
  }
  const a = st.artifact
  const idx = Math.max(0, Math.min(st.versionIdx, a.versions.length - 1))
  st.versionIdx = idx
  const v = a.versions[idx]
  titleEl.textContent = a.title
  verLabel.textContent = `v${v.n}/${a.versions.length}`
  prevBtn.disabled = idx === 0
  nextBtn.disabled = idx === a.versions.length - 1
  const isPreview = st.mode === 'preview'
  codeBtn.disabled = false
  previewBtn.disabled = a.kind === 'code'
  previewBtn.title = a.kind === 'code' ? 'Code artifacts have no preview' : 'Preview the artifact'
  codeBtn.classList.toggle('primary', !isPreview)
  previewBtn.classList.toggle('primary', isPreview)
  copyBtn.disabled = false
  downloadBtn.disabled = false
  saveBtn.disabled = false
  body.textContent = ''
  if (a.kind === 'html') {
    if (isPreview) void renderHtmlCanvasPreview(body, a, v)
    else canvasCodebox(body, v.content, 'html')
  } else if (a.kind === 'svg') {
    // the same two-step the bubble uses (sanitizeSvg, then the DOMParser
    // gate); a markup that fails either step falls back to the code view
    const clean = isPreview ? sanitizeSvg(v.content) : null
    const svg = clean ? parseSanitizedSvg(clean) : null
    if (svg) {
      svg.style.display = 'block'
      svg.style.maxWidth = '100%'
      body.appendChild(svg)
    } else {
      canvasCodebox(body, v.content, 'xml')
    }
  } else if (a.kind === 'markdown') {
    if (isPreview) renderRichInto(body, v.content)
    else canvasCodebox(body, v.content, 'markdown')
  } else {
    canvasCodebox(body, v.content, a.lang)
  }
  applyCanvasViewport()
}

/** Row 45 part 6: the artifact preview frames follow the app theme's
    color-scheme so their scrollbars match (no sandbox/CSP change). */
export function artifactColorScheme(): 'light' | 'dark' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
}
export function syncArtifactFrameColorScheme(): void {
  const scheme = artifactColorScheme()
  for (const f of document.querySelectorAll<HTMLIFrameElement>('iframe[data-artifact-frame]')) {
    f.style.colorScheme = scheme
  }
}
