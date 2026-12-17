/* ============================================================
   Row 47 (ux-batch-3), parts 1, 4, 5 and 6: the pure rules of the
   main-area layout. Kept free of DOM and Electron so the unit tests
   (scripts/test-ux-batch3-layout.mjs) run them under plain Node, and
   so main (the project view's folder resolution) and the renderer
   share one definition.
   ============================================================ */

/* ---------------- part 1: the project view ---------------- */

/** The pseudo session id the Explorer and the source-control panel use
    while a project view is shown (a project with no session selected).
    main resolves it to the project's rootFolder (the folder still comes
    from main's own state, never from the renderer). */
export const PROJECT_VIEW_PREFIX = 'project:'

export function projectViewSessionId(projectId: string): string {
  return `${PROJECT_VIEW_PREFIX}${projectId}`
}

/** The project id inside a pseudo session id, or null for a real one. */
export function parseProjectViewSessionId(id: unknown): string | null {
  if (typeof id !== 'string' || !id.startsWith(PROJECT_VIEW_PREFIX)) return null
  const pid = id.slice(PROJECT_VIEW_PREFIX.length)
  return pid !== '' ? pid : null
}

/* ---------------- part 4: the editor / chat split ---------------- */

/** The editor's share of the main area when nothing is persisted. */
export const SPLIT_DEFAULT_RATIO = 0.5
/** The ratio bounds the persisted value is clamped to. */
export const SPLIT_MIN_RATIO = 0.2
export const SPLIT_MAX_RATIO = 0.8
/** The chat half never gets narrower than this (the composer bar needs it);
    the editor half never narrower than SPLIT_MIN_EDITOR_PX. Stacked, both
    halves keep SPLIT_MIN_PX_STACKED of height. */
export const SPLIT_MIN_PX = 320
export const SPLIT_MIN_EDITOR_PX = 240
export const SPLIT_MIN_PX_STACKED = 160
/** Below this window width the editor and the chat stack vertically. */
export const SPLIT_STACK_BELOW_PX = 1100
/** The draggable divider's thickness. */
export const SPLIT_DIVIDER_PX = 6

/** The settings normalization: a finite number clamped into the bounds
    (rounded to 3 decimals), anything else null (the default 50/50). */
export function normalizeSplitRatio(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  const c = Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, v))
  return Math.round(c * 1000) / 1000
}

export function isStackedSplit(windowWidth: number): boolean {
  return windowWidth < SPLIT_STACK_BELOW_PX
}

/** The editor's and the chat's sizes (px) along the split axis for a main
    area of `size` px: the ratio applies to the space left after the
    divider, then the editor keeps at least `minEditor` and the chat at
    least `minChat` (when the area is too small for both, it is split
    evenly). */
export function splitSizes(size: number, ratio: number | null, minEditor = SPLIT_MIN_EDITOR_PX, minChat = SPLIT_MIN_PX): { editor: number; chat: number } {
  const r = normalizeSplitRatio(ratio) ?? SPLIT_DEFAULT_RATIO
  const free = Math.max(0, size - SPLIT_DIVIDER_PX)
  if (free < minEditor + minChat) {
    const half = Math.floor(free / 2)
    return { editor: half, chat: free - half }
  }
  const editor = Math.min(free - minChat, Math.max(minEditor, Math.round(free * r)))
  return { editor, chat: free - editor }
}

/** The ratio a divider drag lands on: `offset` px from the main area's
    start, kept inside the min sizes and the ratio bounds. */
export function ratioFromOffset(offset: number, size: number, minEditor = SPLIT_MIN_EDITOR_PX, minChat = SPLIT_MIN_PX): number {
  const free = Math.max(1, size - SPLIT_DIVIDER_PX)
  const lo = Math.max(SPLIT_MIN_RATIO, Math.min(0.5, minEditor / free))
  const hi = Math.min(SPLIT_MAX_RATIO, Math.max(0.5, 1 - minChat / free))
  const raw = offset / free
  const c = Math.min(hi, Math.max(lo, raw))
  return Math.round(c * 1000) / 1000
}

/* ---------------- part 5: the attachment chips ---------------- */

function baseName(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return i < 0 ? p : p.slice(i + 1)
}

export function formatChipSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/** What one chip above the composer input shows: the name, the muted
    size, the full path in the title and the remove button's label. */
export function attachmentChip(path: string, size?: number | null): { name: string; size: string; title: string; removeLabel: string } {
  const name = baseName(path) || path
  return { name, size: formatChipSize(size), title: path, removeLabel: `Remove ${name}` }
}

/* ---------------- part 6: the Explorer's folder actions ---------------- */

export type FolderAction = 'change' | 'close' | 'reveal'

export interface FolderMenuItem {
  action: FolderAction
  label: string
  disabled: boolean
  title: string
}

/** The Explorer root row's menu. A session inside a project (and the
    project view itself) keeps the project's folder: Change and Close are
    disabled there, Reveal stays. */
export function folderMenuItems(opts: { hasFolder: boolean; inProject: boolean }): FolderMenuItem[] {
  const lockTitle = 'Sessions in a project use the project folder'
  return [
    {
      action: 'change',
      label: 'Change folder',
      disabled: opts.inProject,
      title: opts.inProject ? lockTitle : 'Choose another work folder',
    },
    {
      action: 'close',
      label: 'Close folder',
      disabled: opts.inProject || !opts.hasFolder,
      title: opts.inProject ? lockTitle : 'Close the work folder',
    },
    {
      action: 'reveal',
      label: 'Reveal in file manager',
      disabled: !opts.hasFolder,
      title: 'Open the folder in the system file manager',
    },
  ]
}

/** The top bar's clickable folder label. */
export function topBarFolderLabel(workFolder: string | null): string {
  return workFolder && workFolder !== '' ? workFolder : 'no folder'
}

/* ---------------- integration of row 47 A and B ---------------- */

/** The agent-run messages the project view's Explorer reads its marks from
    (row 47 part 3 (b): outside git the tree's letters come from the
    checkpoints of the runs): every run of the project's sessions that work
    in the project's folder. Without this the project view, which has no
    messages of its own, showed a non-git project's tree with no letters at
    all although its sessions' runs had changed files. */
export function projectViewRunMessages<M extends { kind?: string; agentRunId?: string | null }>(
  rootFolder: string,
  sessions: ReadonlyArray<{ projectId?: string | null; workFolder?: string | null; messages?: ReadonlyArray<M> }>,
  projectId: string,
): M[] {
  const out: M[] = []
  for (const s of sessions) {
    if (!s || s.projectId !== projectId || s.workFolder !== rootFolder) continue
    for (const m of s.messages ?? []) {
      if (m && m.kind === 'run' && typeof m.agentRunId === 'string' && m.agentRunId !== '') out.push(m)
    }
  }
  return out
}

/** What a finished agent run refreshes in the Explorer: 'session' when the
    run's own session is shown (tree + open tabs, row 43), 'tree' when the
    project view shows the same folder (the tree's git letters and marks;
    the project view has no tabs), 'none' otherwise (another session's tree
    refreshes when it becomes current). */
export function afterRunTarget(
  shown: { id: string; workFolder: string | null } | null,
  run: { sessionId: string; workFolder: string | null },
): 'session' | 'tree' | 'none' {
  if (!shown || !shown.workFolder) return 'none'
  if (shown.id === run.sessionId) return 'session'
  if (parseProjectViewSessionId(shown.id) !== null && run.workFolder !== null && shown.workFolder === run.workFolder) return 'tree'
  return 'none'
}

/* ---------------- row 87 (owner-batch-2): the editor's own UX rules ---------------- */

/** Row 87 item 6: the editor tabs that get the Preview / Code switch - the
    html pages (.html / .htm, any case). Code stays the default view. */
export function isHtmlPreviewTab(rel: string): boolean {
  return typeof rel === 'string' && /\.(html|htm)$/i.test(rel)
}

/** Row 87 item 7: after a Delete, every open tab at the deleted path or
    below it closes (a file inside a trashed folder is gone too); a tab
    elsewhere stays. Pure: the rel lists compare as '/'-separated paths. */
export function relsAtOrUnder(rels: readonly string[], deletedRel: string): string[] {
  const base = deletedRel.replace(/^\/+|\/+$/g, '')
  if (base === '') return []
  const out: string[] = []
  for (const rel of rels) {
    const r = rel.replace(/^\/+/, '')
    if (r === base || r.startsWith(`${base}/`)) out.push(rel)
  }
  return out
}

/** Row 87 item 8: the editor's tab bar scrolls horizontally and hides its
    scrollbar, so a vertical wheel over it has no visible effect; the wheel
    then scrolls the bar by the same amount. The delta mode (0 = pixels,
    1 = lines, 2 = pages, the DOM spec's) is normalised to pixels. */
export function tabWheelScrollLeft(deltaY: number, deltaMode?: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0
  const px = deltaMode === 1 ? deltaY * 40 : deltaMode === 2 ? deltaY * 320 : deltaY
  return px
}

/** Review 87 F3: the served id of an html tab's preview. The frame URL is
    purr-artifact://<id>/1, so the same id for new text could show a cached
    page: a text the tab has not served yet gets a new id (and the caller
    drops the old entry), the same text keeps its id. Pure. */
export function htmlPreviewServeId(
  prev: { id: string; content: string } | undefined,
  content: string,
  mint: () => string,
): { id: string; content: string; dropId: string | null } {
  if (prev && prev.content === content) return { id: prev.id, content, dropId: null }
  return { id: mint(), content, dropId: prev ? prev.id : null }
}
