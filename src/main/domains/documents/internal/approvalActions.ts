/* Row 59 part 2: the one way a folder or file becomes approved. Only the
   IPC handlers of main-side user actions call these: the folder dialog
   (fs:pick-folder, projects:pick), the open-files dialog (fs:pick-files)
   and a real drop the preload reports (fs:approve-dropped). Each approval
   reaches the in-process gates at once and main's persisted record (memory
   domain, approvals.ts), so it survives a restart; nothing the renderer
   writes (store:save, projects:add) ever lands here. */
import { UnapprovedFolderError, folderApproved, getApprovals, recordApprovals } from '../../memory/index'
import { readGate } from './readGate'
import { writeGate } from './writeGate'

/** A folder the folder dialog returned (null on cancel: nothing). */
export async function approvePickedFolder(p: unknown): Promise<void> {
  if (typeof p !== 'string' || p === '') return
  writeGate.approveRoot(p)
  readGate.approveRoot(p)
  await recordApprovals({ roots: [p] }).catch(() => undefined)
}

/** Files the open dialog returned or the user dropped (exact paths). */
export async function approvePickedFiles(paths: readonly unknown[]): Promise<void> {
  const kept = paths.filter((p): p is string => typeof p === 'string' && p !== '')
  if (kept.length === 0) return
  for (const p of kept) readGate.approveFile(p)
  await recordApprovals({ files: kept }).catch(() => undefined)
}

/** True when main approved this folder (picked it, or it lies inside one). */
export function isFolderApproved(folder: unknown): boolean {
  return folderApproved(folder, getApprovals())
}

/** The folder itself when approved (or null when there is none); an
    unapproved folder throws the clear refusal (UnapprovedFolderError). */
export function requireApprovedFolder(folder: string | null): string | null {
  if (folder === null) return null
  if (!isFolderApproved(folder)) throw new UnapprovedFolderError(folder)
  return folder
}
