/* Refactor C2: the projects:* channels, moved verbatim from src/main/index.ts.
   Channel names and payloads unchanged. */
import { ipcMain } from 'electron'
import type { Project } from '../../../../shared/contracts/types'
import { getProjects } from '../../memory/index'
import { addProject, pickProjectFolder, projectInstructions, removeProject, renameProject } from './projects'
import { approvePickedFolder } from './approvalActions'

/* ---------------- IPC: proiecte (row 02) ---------------- */

/** Row 59 part 2: the hidden test mode's queued folder-dialog answer (the
    fs:pick-folder queue of row 47 part 6), so the runtime checks add a
    project through the real projects:pick approval; undefined = no queued
    answer (always outside test mode, where the wiring passes nothing). */
export type QueuedFolderPick = () => string | null | undefined

export function regProjects(queuedPick?: QueuedFolderPick): void {
  // same pattern as settings:set: validation lives in projects.ts, so a wrong
  // IPC payload is refused in main instead of poisoning the store; unknown ids
  // are refused, never guessed (plan, section 1.4)
  ipcMain.handle('projects:list', (): Project[] => getProjects())
  // row 59 part 2: addProject accepts only a folder main approved (the
  // picker below); a path the renderer made up is refused
  ipcMain.handle('projects:add', (_ev, req: unknown): Promise<Project> => addProject(req))
  ipcMain.handle('projects:rename', (_ev, req: unknown): Promise<Project> => renameProject(req))
  ipcMain.handle('projects:remove', (_ev, req: unknown): Promise<void> => removeProject(req))
  ipcMain.handle('projects:instructions', (_ev, req: unknown): Promise<{ instructions: string | null }> => projectInstructions(req))
  // row 55 (audit zone 1, F4): a picked project folder is a write root
  // row 57 part 5a: and a read root; row 59 part 2: approved in main's
  // persisted record (approvalActions.ts), the only way a project root is
  ipcMain.handle('projects:pick', async (ev) => {
    const queued = queuedPick?.()
    const picked = queued !== undefined ? queued : await pickProjectFolder(ev)
    await approvePickedFolder(picked)
    return picked
  })
}
