/* workspace: attaching files and the session's work folder (pick, close,
   reveal) */
import { cur, projectViewId, projects } from './state'
import { ensureMeta } from './files'
import { attachKey } from '../../../../../shared/attachPaths'
import { renderAll, toast, schedulePersist, api, flushPersist, $, syncRightPanelVisibility } from '../../../shell'
import { explorerSessionId } from './projectView'
/* native dialogs: add files, pick work folder */

/** Row 43 part 4: what '+ Add' does for a set of absolute paths - the
    explorer's context menu and the editor's toolbar button reuse it (the
    attach lands in the session's file list exactly as '+ Add' does). */
export async function attachPathsToSession(paths: string[]): Promise<void> {
  if (paths.length === 0) return
  const s = cur()
  const before = s.files.length
  for (const p of paths) {
    // row 79 (O10): the same file spelled with other separators or letter
    // case (Windows) is the entry already in the list, never a second one
    const key = attachKey(p)
    let kept = s.files.find((f) => attachKey(f) === key)
    if (kept === undefined) {
      s.files.push(p)
      kept = p
    }
    try { await ensureMeta(kept) } catch { /* unreadable file: stays in the list, preview will show the error */ }
  }
  void renderAll()
  const added = s.files.length - before
  toast(added > 0 ? `${added} file(s) attached to the session` : 'File list updated')
  schedulePersist()
}

async function addFilesViaDialog(): Promise<void> {
  const paths = await api.fs.pickFiles()
  await attachPathsToSession(paths)
}

/** Row 47 part 6: true when the shown folder belongs to a project (a
    session inside a project, or the project view): it keeps the project's
    folder, so Change and Close are not offered. */
export function folderLockedToProject(): boolean {
  if (projectViewId !== null) return true
  const s = cur()
  return !!s && typeof s.projectId === 'string' && s.projectId !== '' && projects.some((p) => p.id === s.projectId)
}

/** Row 47 part 6: choose (or change) the session's work folder. The folder
    shows in the Explorer; files are attached one by one (the paperclip, the
    Explorer's 'Add to context'), no longer all at once. */
export async function pickWorkFolder(): Promise<void> {
  if (projectViewId !== null) return
  if (folderLockedToProject()) {
    toast('Sessions in a project use the project folder', '!')
    return
  }
  const dir = await api.fs.pickFolder()
  if (!dir) return
  const s = cur()
  s.workFolder = dir
  toast(`Work folder: ${dir}`)
  // owner 2026-12-19: with a folder the right panel keeps its place
  syncRightPanelVisibility()
  void renderAll()
  schedulePersist()
}

/** Row 59 part 2: the 'Choose folder' main's refusal offers (a session or
    project whose folder main never approved). The folder picker is the
    only way a folder is approved: main records what it returns. A free
    session takes the picked folder as its work folder; a session inside a
    project keeps the project's folder (picking that folder approves it). */
export async function chooseFolderAgain(): Promise<void> {
  const dir = await api.fs.pickFolder()
  if (!dir) return
  if (projectViewId === null && !folderLockedToProject()) {
    const s = cur()
    if (s) {
      s.workFolder = dir
      toast(`Work folder: ${dir}`)
      schedulePersist()
      syncRightPanelVisibility()
    }
  }
  await flushPersist()
  void renderAll()
}

/** Row 47 part 6: 'Close folder' (the old Work folder section's clear). */
export function closeWorkFolder(): void {
  if (projectViewId !== null || folderLockedToProject()) return
  const s = cur()
  if (!s?.workFolder) return
  s.workFolder = null
  // owner 2026-12-19: without a folder the right panel waits for the canvas
  syncRightPanelVisibility()
  void renderAll()
  toast('Work folder cleared')
  schedulePersist()
}

/** Row 47 part 6: 'Reveal in file manager' - main opens the persisted
    session's folder (never a path sent from here). */
export async function revealWorkFolder(): Promise<void> {
  const sid = explorerSessionId()
  if (!sid) return
  await flushPersist()
  try {
    const r = await api.explorer.reveal({ sessionId: sid })
    if (!r.ok) toast(r.error ?? 'The folder could not be opened.', '!')
    else {
      // the folder main opened, on the root row (the runtime checks read it)
      const root = $('#explorerRoot')
      if (root && r.path) root.dataset.revealed = r.path
    }
  } catch {
    toast('The folder could not be opened.', '!')
  }
}

$('#btnAttach').addEventListener('click', () => { void addFilesViaDialog() })
// row 47 part 6: the top bar's folder path changes the folder too
$('#ctxFolder').addEventListener('click', () => { void pickWorkFolder() })
