/* workspace: projects (add from a folder, a project session, remove) */
import { api, toast, renderAll, $, schedulePersist } from '../../../shell'
import { setProjects, state, setProjectViewId, newSession, projects, collapsedProjects } from './state'
import type { Project } from '../../../../../shared/contracts/types'
import { reusableEmptySession, repointMovedSessions } from '../../../../../shared/uxFixes'
import { switchSession, followActiveProjectToCurrent } from './sessions'
/* ---------------- projects (row 02) ---------------- */

/**
 * row 02: #btnNewProject picks a folder with the native dialog, then asks
 * main to add it. A folder that is already a project is refused by main and
 * gets the row's toast instead of a second project for the same folder.
 */
async function addProjectFromPicker(): Promise<void> {
  let folder: string | null = null
  try {
    folder = await api.projects.pick()
  } catch {
    toast('Could not open the folder picker', '!')
    return
  }
  if (!folder) return
  try {
    const p = await api.projects.add({ rootFolder: folder })
    setProjects(await api.projects.list())
    void renderAll()
    toast(`Project added: ${p.name}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    toast(msg.includes('already a project') ? 'That folder is already a project' : `Could not add the project: ${msg}`, '!')
  }
}
$('#btnNewProject').addEventListener('click', () => { void addProjectFromPicker() })

/**
 * row 02: the + on a project group creates a session that inherits the
 * project folder as its work folder; the title stays 'New session' until
 * the first message, exactly like createSession.
 */
export function createProjectSession(p: Project): void {
  // row 50 (owner addition 3): an empty session of this project is reused
  // instead of stacking a second empty 'New session'
  const reuse = reusableEmptySession(state.sessions, p.id, state.currentId)
  if (reuse !== null) {
    if (!reuse.workFolder) reuse.workFolder = p.rootFolder
    if (reuse.id !== state.currentId) switchSession(reuse.id)
    setProjectViewId(null)
    followActiveProjectToCurrent()
    void renderAll()
    $<HTMLTextAreaElement>('#composerInput').focus()
    schedulePersist()
    return
  }
  // row 48 part 1: the mode is gone; the session is created like any other
  const s = newSession({ title: 'New session', workFolder: p.rootFolder, projectId: p.id })
  state.currentId = s.id
  setProjectViewId(null) // row 47 part 1: the new session leaves the project view
  // row 46 part 5: the new session is selected, so the active project follows
  // it (the + creates under the very project it selects)
  followActiveProjectToCurrent()
  void renderAll()
  toast(`New session in ${p.name}`)
  $<HTMLTextAreaElement>('#composerInput').focus()
  schedulePersist()
}

/**
 * row 02 (c): removing a project re-points its sessions to General and
 * persists; the sessions themselves are never deleted. main drops the
 * project from its cache; the renderer owns the session side.
 */
export async function removeProject(id: string): Promise<void> {
  try {
    await api.projects.remove({ id })
  } catch (err) {
    toast(err instanceof Error ? err.message : 'Could not remove the project', '!')
    return
  }
  // row 87 item 2: the root folder must be read BEFORE the project leaves
  // the list - a moved session that still pointed at it loses the folder
  const removed = projects.find((p) => p.id === id)
  const rootFolder = typeof removed?.rootFolder === 'string' && removed.rootFolder !== '' ? removed.rootFolder : null
  setProjects(projects.filter((p) => p.id !== id))
  collapsedProjects.delete(id)
  const moved = repointMovedSessions(state.sessions, id, rootFolder)
  void renderAll()
  toast(moved > 0 ? `Project removed; ${moved} session${moved === 1 ? '' : 's'} moved to General` : 'Project removed')
  schedulePersist()
}
