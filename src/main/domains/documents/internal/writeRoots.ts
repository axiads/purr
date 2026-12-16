/* Row 55 (audit zone 1, F4): the work folders the persisted state knows
   (every session's effective work folder and every project's root folder),
   the persisted half of the fs:write-file gate's roots (writeGate.ts). Read
   from main's own store, never from the renderer. Never throws.

   Row 59 part 2 (row 57 decision 2): the persisted state is written by the
   renderer (store:save), so it no longer decides on its own: a folder or
   file counts only where main's approval record (memory domain,
   approvals.ts) approved it through a picker or a drop. */
import { currentState, fileApproved, folderApproved, getApprovals, loadState } from '../../memory/index'
import { effectiveWorkFolder } from '../../../../shared/uxFixes'

export async function persistedWorkRoots(): Promise<string[]> {
  try {
    const persisted = await loadState()
    const approvals = getApprovals()
    const projects = persisted?.projects ?? []
    const out: string[] = []
    for (const s of persisted?.sessions ?? []) {
      if (!s || typeof s !== 'object') continue
      const f = effectiveWorkFolder(s as { workFolder?: unknown; projectId?: unknown }, projects)
      if (f && folderApproved(f, approvals)) out.push(f)
    }
    for (const p of projects) {
      const root = p && typeof p === 'object' ? (p as { rootFolder?: unknown }).rootFolder : null
      if (typeof root === 'string' && root !== '' && folderApproved(root, approvals)) out.push(root)
    }
    return out
  } catch {
    return []
  }
}

/** Row 57 part 5a: the persisted half of the read gate's roots
    (readGate.ts): the same work folders as above plus every file attached
    to a persisted session (exact paths). From main's last known state
    (currentState: no disk read per call). Never throws. Row 59 part 2:
    approved folders and files only. */
export async function persistedReadRoots(): Promise<{ workRoots: string[]; files: string[] }> {
  try {
    const persisted = await currentState()
    const approvals = getApprovals()
    const projects = persisted?.projects ?? []
    const workRoots: string[] = []
    const files: string[] = []
    for (const s of persisted?.sessions ?? []) {
      if (!s || typeof s !== 'object') continue
      const f = effectiveWorkFolder(s as { workFolder?: unknown; projectId?: unknown }, projects)
      if (f && folderApproved(f, approvals)) workRoots.push(f)
      const attached = (s as { files?: unknown }).files
      if (Array.isArray(attached)) {
        for (const a of attached) if (typeof a === 'string' && a !== '' && fileApproved(a, approvals)) files.push(a)
      }
    }
    for (const p of projects) {
      const root = p && typeof p === 'object' ? (p as { rootFolder?: unknown }).rootFolder : null
      if (typeof root === 'string' && root !== '' && folderApproved(root, approvals)) workRoots.push(root)
    }
    return { workRoots, files }
  } catch {
    return { workRoots: [], files: [] }
  }
}
