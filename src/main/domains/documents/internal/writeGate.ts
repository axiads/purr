/* ============================================================
   Row 55 (audit zone 1, F4): the fs:write-file gate.

   The renderer asks main to write a file in two situations
   only: a path the user just chose in the save dialog
   (dialog:save), or a file directly inside the session's work
   folder (the CSV/text "save to folder" helpers). Before this
   gate the channel wrote ANY absolute path (and created its
   parent folders), so a renderer bug or a compromised renderer
   dependency escalated to an arbitrary file write.

   allows(path, persistedRoots) is true only for:
   - a path the save dialog returned in this process (exact), or
   - a path strictly inside an approved root: a folder the
     folder dialog returned in this process, or a work folder /
     project folder from the persisted state (passed in by the
     caller), and never inside that root's .purr folder.
   Lexical only (the renderer is first-party; this is a bound,
   not a sandbox). Pure: no electron, no fs.
   ============================================================ */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { crossesProtected, isPurrSegment } from '../../safety/index'

/** At most this many dialog-approved paths are remembered (oldest dropped). */
const MAX_APPROVED_FILES = 200

export class WriteGate {
  private readonly files: string[] = []
  private readonly roots = new Set<string>()

  /** A path returned by the save dialog. */
  approveFile(p: unknown): void {
    if (typeof p !== 'string' || !isAbsolute(p)) return
    const abs = resolve(p)
    if (this.files.includes(abs)) return
    this.files.push(abs)
    if (this.files.length > MAX_APPROVED_FILES) this.files.shift()
  }

  /** A folder returned by the folder dialog (work folder, project folder). */
  approveRoot(p: unknown): void {
    if (typeof p !== 'string' || !isAbsolute(p)) return
    this.roots.add(resolve(p))
  }

  /** Row 62 review: protectedPaths (the memory domain's protectedFolders())
      keep a root from reaching into a protected folder below it (purr's
      userData, ~/.ssh, the user's list) - lexical like the rest. */
  allows(p: unknown, persistedRoots: readonly unknown[], protectedPaths: readonly string[] = []): boolean {
    if (typeof p !== 'string' || p === '' || !isAbsolute(p)) return false
    const abs = resolve(p)
    if (this.files.includes(abs)) return true
    const roots = [...this.roots]
    for (const r of persistedRoots) if (typeof r === 'string' && isAbsolute(r)) roots.push(resolve(r))
    return roots.some((root) => {
      const rel = relative(root, abs)
      if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return false
      if (protectedPaths.length > 0 && crossesProtected(root, abs, protectedPaths)) return false
      return !isPurrSegment(rel.split(sep)[0] ?? '')
    })
  }
}

/** The process-wide gate the IPC wiring uses. */
export const writeGate = new WriteGate()
