/* workspace: the project view and the session the Explorer shows */
import { setProjectViewId, projectViewProject, projectViewId, state } from './state'
import { emit, closeEditorView, renderAll, $ } from '../../../shell'
import { fileIconSvg, folderIcon } from '../../../fileIcons'
import { projectViewSessionId, projectViewRunMessages } from '../../../../../shared/layoutUx'
import type { ExplorerSession } from '../../../explorerEditor'
import { createProjectSession } from './projects'
import { switchSession } from './sessions'
export function showProjectView(pid: string): void {
  setProjectViewId(pid)
  // the canvas and the editor belong to the session that is no longer shown
  // (the canvas closes its view and the composer its slash menu, subscribed
  // on the bus, in that order)
  emit('session:leaving', { reason: 'project-view' })
  closeEditorView()
  void renderAll()
  $('#leftPanel').classList.remove('open')
}

export function renderProjectView(): void {
  const view = $('#projectView')
  if (!view) return
  const p = projectViewProject()
  if (projectViewId !== null && !p) setProjectViewId(null) // the project is gone
  view.style.display = p ? 'flex' : 'none'
  if (!p) return
  $('#projectViewIco').innerHTML = fileIconSvg(folderIcon(true), 28)
  $('#projectViewName').textContent = p.name
  const path = $('#projectViewPath')
  path.textContent = p.rootFolder
  path.title = p.rootFolder
  const n = state.sessions.filter((x) => x.projectId === p.id).length
  $('#projectViewCount').textContent = n === 0 ? 'No sessions yet.' : `${n} session${n === 1 ? '' : 's'} in this project.`
}

$('#btnProjectViewNew').addEventListener('click', () => {
  const p = projectViewProject()
  if (p) createProjectSession(p)
})

/** The id the Explorer and source control ask main with: the project view's
    pseudo id, or the current session's id. */
export function explorerSessionId(): string | null {
  const p = projectViewProject()
  if (p) return projectViewSessionId(p.id)
  return state.currentId
}

/** The session the Explorer and source control show: the project view's
    pseudo session (the project's folder, no tabs, no files) or the current
    session. */
export function explorerSession(): ExplorerSession | null {
  const p = projectViewProject()
  // row 47 integration: the project's runs give the non-git tree its marks
  if (p) return { id: projectViewSessionId(p.id), workFolder: p.rootFolder, files: [], editorTabs: null, editorActive: null, messages: projectViewRunMessages(p.rootFolder, state.sessions, p.id) }
  return state.sessions.find((x) => x.id === state.currentId) ?? null
}

/** Opening a file (or attaching one) from the project view needs a real
    session: the project's newest session is selected, or a new one is
    created in the project. */
export function ensureSessionForProjectView(): void {
  const p = projectViewProject()
  if (!p) return
  const existing = state.sessions.find((x) => x.projectId === p.id)
  if (existing) switchSession(existing.id)
  else createProjectSession(p)
}
