/* workspace: session switch, create, delete and the active project */
import { state, activeProject, setProjectViewId, newSession, setActiveProjectId, activeProjectId } from './state'
import { toast, api, emit, renderAll, schedulePersist, $, closeEditorView, syncRightPanelVisibility } from '../../../shell'
import { reusableEmptySession } from '../../../../../shared/uxFixes'
import { setPop, setModelPop, setReasonMenu } from '../../providers'
import { clearArtifactViewModes, clearChartViewModes } from '../../../richRender'
import { renderSessions } from './sidebar'
import { extractFactsOnLeave } from './memory'
export function deleteSession(id: string): void {
  const idx = state.sessions.findIndex((s) => s.id === id)
  if (idx === -1) return
  if (state.sessions.length === 1) {
    toast('You cannot delete the last session', '!')
    return
  }
  // row 48 part 6: the session's background processes stop with it (no
  // orphans); the registry kills their whole process groups
  void api.agent.processes.stopSession(id)
  state.sessions.splice(idx, 1)
  // row 24: an open canvas for the deleted session closes with it (the
  // canvas subscribes on the bus)
  emit('session:deleted', { id })
  if (state.currentId === id) {
    state.currentId = state.sessions[0].id
    // row 46 part 5: the new current session is selected by the deletion, the
    // active project follows it like any other selection
    followActiveProjectToCurrent()
  }
  void renderAll()
  toast('Session deleted')
  schedulePersist()
}

function createSession(): void {
  // row 49 part 9: New session REUSES the current session when it is still
  // empty (no messages, no files) and in the same project - no stack of
  // empty sessions; it leaves the project view and focuses the composer
  const proj = activeProject()
  // row 50 (owner addition 3): ANY empty session of the same project is
  // reused (the current one first), so empties never stack up
  const reuse = reusableEmptySession(state.sessions, proj?.id ?? null, state.currentId)
  if (reuse !== null) {
    if (reuse.id !== state.currentId) switchSession(reuse.id)
    setProjectViewId(null) // row 47 part 1: a new session leaves the project view
    void renderAll()
    $<HTMLTextAreaElement>('#composerInput').focus()
    return
  }
  // row 42 part 4: a new session starts at Auto; row 42 part 8: with an
  // active project selected the session is created inside it, with the
  // project's root folder as its work folder
  setProjectViewId(null) // row 47 part 1: a new session leaves the project view
  const s = newSession({
    title: 'New session',
    ...(proj ? { projectId: proj.id, workFolder: proj.rootFolder } : {}),
  })
  state.currentId = s.id
  void renderAll()
  toast(proj ? `New session in ${proj.name}` : 'New session started')
  $<HTMLTextAreaElement>('#composerInput').focus()
  schedulePersist()
}

/** row 42 part 8: select (or clear, id null) the active project; the header
    highlight, the New session label and the persisted state all follow. */
export function setActiveProject(id: string | null): void {
  setActiveProjectId(id)
  syncNewSessionButton()
  renderSessions()
  schedulePersist()
}

/** row 46 part 5: the active project follows the CURRENT session - a session
    selects its own project, a General session (no projectId) clears the
    selection. The caller re-renders right after (renderAll / renderSessions),
    so the header highlight and the New-session label update at once. Clicking
    a project head still selects explicitly through setActiveProject. */
export function followActiveProjectToCurrent(): void {
  const s = state.sessions.find((x) => x.id === state.currentId)
  const pid = s && typeof s.projectId === 'string' && s.projectId ? s.projectId : null
  if (activeProjectId === pid) return
  setActiveProjectId(pid)
  syncNewSessionButton()
  schedulePersist()
}

/** row 42 part 8: the New session button label names the active project
    ("New session in purr-website"); without one it stays "New session". */
export function syncNewSessionButton(): void {
  const lab = $('#btnNewSessionLabel')
  if (!lab) return
  const p = activeProject()
  lab.textContent = p ? `New session in ${p.name}` : 'New session'
  // row 49 part 14: the button never wraps (one line, the project name with
  // an ellipsis); the full label stays reachable as the title
  lab.title = lab.textContent
}

$('#btnNewSession').addEventListener('click', createSession)
// row 78: the shortcut hint names the key of this OS (Cmd on macOS, Ctrl on
// Windows and Linux); index.html ships the macOS glyph
{
  const kbd = document.querySelector('#btnNewSession kbd')
  if (kbd && !/Mac/i.test(navigator.platform)) kbd.textContent = 'Ctrl+N'
}
document.addEventListener('keydown', (ev) => {
  // row 42 part 8: Ctrl/Cmd+N creates the session inside the active project
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'n') { ev.preventDefault(); createSession() }
  if (ev.key === 'Escape') { setPop(false); setModelPop(false); setReasonMenu(false); $('#previewModal').classList.remove('open') }
})

export function switchSession(id: string): void {
  const leaving = state.currentId
  state.currentId = id
  // row 47 part 1: choosing a session leaves the project view
  setProjectViewId(null)
  // row 46 part 5: the active project follows the selected session (a General
  // session clears it); the header highlight and the New-session label update
  // with the render below, at once
  followActiveProjectToCurrent()
  // row 24: the canvas belongs to the session it was opened in; closing the
  // view and serving nothing (empty entries replace main's map whole) keeps
  // the old session's artifacts unreachable (the canvas closes its view and
  // clears its served map; row 45 part 9: the composer closes its slash
  // menu, it never follows a session switch; both subscribed on the bus)
  emit('session:leaving', { reason: 'switch' })
  // review 1 F4: the editor view belongs to the session too; the module
  // keeps the leaving session's tabs (drafts included) in memory
  closeEditorView()
  // row 45 part 6: the artifact cards' Preview/Code choice is remembered
  // per artifact WHILE THE SESSION IS OPEN; a switch forgets it (row 64:
  // the chart cards' Preview/Code too)
  clearArtifactViewModes()
  clearChartViewModes()
  // owner 2026-12-19: the new session's folder and canvas decide the right
  // panel's place
  syncRightPanelVisibility()
  void api.artifacts.serve({ sessionId: id, entries: [] }).catch(() => undefined)
  void renderAll()
  $('#leftPanel').classList.remove('open')
  schedulePersist()
  if (leaving && leaving !== id) void extractFactsOnLeave(leaving)
}
