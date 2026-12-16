/* workspace: the chat header (title, folder, file count) and the title edit */
import { cur, projectViewProject, projects, projectViewId, state } from './state'
import { $, flushPersist, api, schedulePersist, toast } from '../../../shell'
import { effectiveWorkFolder, folderCountLabel, cleanTypedTitle } from '../../../../../shared/uxFixes'
import { topBarFolderLabel } from '../../../../../shared/layoutUx'
import { folderLockedToProject } from './folder'
import { renderSessions } from './sidebar'
/* ---------------- general render ---------------- */

export function renderHeader(): void {
  const s = cur()
  const folderBtn = $<HTMLButtonElement>('#ctxFolder')
  const rest = $('#ctxRest')
  // row 47 part 1: the project view names the project and its folder
  const pv = projectViewProject()
  if (pv) {
    $('#sessionTitle').textContent = pv.name
    folderBtn.textContent = pv.rootFolder
    folderBtn.title = pv.rootFolder
    folderBtn.disabled = true
    folderBtn.style.cursor = 'default'
    rest.textContent = ''
    return
  }
  if (!titleEditing) $('#sessionTitle').textContent = s.title
  $('#sessionTitle').title = 'Double-click to rename'
  // row 47 part 6: the folder path is clickable (change the folder); a
  // session inside a project keeps the project's folder (row 50 item 4: the
  // effective folder, session.workFolder ?? the project's)
  const locked = folderLockedToProject()
  const folder = effectiveWorkFolder(s, projects)
  folderBtn.textContent = topBarFolderLabel(folder)
  folderBtn.title = locked ? 'Sessions in a project use the project folder' : (folder ? `${folder} - click to change the work folder` : 'Choose a work folder')
  folderBtn.disabled = locked
  folderBtn.style.cursor = locked ? 'default' : 'pointer'
  // row 50 (owner addition 5): the number says what it counts - the files
  // of the work folder, from the same listing the agent's list_files walks;
  // attachments are chips in the composer, never counted here
  const c = folderCount && folderCount.sessionId === s.id && folderCount.folder === folder ? folderCount : null
  const label = folderCountLabel(c ? c.count : null, c ? c.more : false, folder !== null)
  rest.textContent = label ? ` · ${label}` : ''
  if (folder !== null && !c) void refreshFolderCount()
}

/** row 50 (owner addition 5): the header's folder count, per session+folder */
export let folderCount: { sessionId: string; folder: string; count: number | null; more: boolean } | null = null
let folderCountBusy = false
async function refreshFolderCount(): Promise<void> {
  const s = cur()
  if (!s || projectViewId !== null || folderCountBusy) return
  const folder = effectiveWorkFolder(s, projects)
  if (folder === null) return
  folderCountBusy = true
  try {
    await flushPersist()
    const r = await api.explorer.count({ sessionId: s.id })
    folderCount = { sessionId: s.id, folder, count: r.count, more: r.more }
  } catch {
    folderCount = { sessionId: s.id, folder, count: null, more: false }
  } finally {
    folderCountBusy = false
  }
  if (cur()?.id === s.id) renderHeader()
}

/** row 50 (owner addition 3): the title is editable by double-click (the
    sidebar row or the top-bar title); Enter or leaving the field saves,
    Escape cancels, an empty title is refused. */
export let titleEditing = false
function startTitleEdit(el: HTMLElement, sessionId: string): void {
  const sess = state.sessions.find((x) => x.id === sessionId)
  if (!sess || titleEditing) return
  titleEditing = true
  const before = sess.title
  el.contentEditable = 'true'
  el.setAttribute('data-editing', 'true')
  el.textContent = before
  el.focus()
  const range = document.createRange()
  range.selectNodeContents(el)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  let done = false
  const finish = (save: boolean): void => {
    if (done) return
    done = true
    titleEditing = false
    el.contentEditable = 'false'
    el.removeAttribute('data-editing')
    el.removeEventListener('keydown', onKey)
    el.removeEventListener('blur', onBlur)
    const next = save ? cleanTypedTitle(el.textContent) : null
    if (next !== null && next !== before) {
      sess.title = next
      schedulePersist()
      toast('Session renamed')
    }
    renderSessions()
    renderHeader()
  }
  const onKey = (ev: KeyboardEvent): void => {
    ev.stopPropagation()
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true) }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false) }
  }
  const onBlur = (): void => { finish(true) }
  el.addEventListener('keydown', onKey)
  el.addEventListener('blur', onBlur)
}

$('#sessionList').addEventListener('dblclick', (ev) => {
  const item = (ev.target as HTMLElement).closest<HTMLElement>('.session-item')
  const id = item?.getAttribute('data-session-id')
  if (!id) return
  // the first click of the double-click may have re-rendered the list: the
  // row of the same session is looked up again
  const row = document.querySelector<HTMLElement>(`#sessionList .session-item[data-session-id="${CSS.escape(id)}"] .s-name`)
  if (row) startTitleEdit(row, id)
})
$('#sessionTitle').addEventListener('dblclick', () => {
  if (projectViewId !== null || state.currentId === null) return
  startTitleEdit($('#sessionTitle'), state.currentId)
})

/** row 50 (owner addition 5): a run may have added or removed files: the
    next header render counts again */
export function resetFolderCount(): void { folderCount = null }
