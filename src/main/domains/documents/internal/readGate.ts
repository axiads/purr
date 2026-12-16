/* ============================================================
   Row 57 part 5a (owner decision 2026-12-16): the read gate.

   Row 55 left the read channels renderer-trusted (TRIAGE-1,
   decision 1). Every IPC that reads a file or a folder from a
   path the renderer sends (fs:read-file, docs:parse, fs:stat,
   fs:list-folder, skills:import, the attached files of
   agent:start) now asks this gate first, exactly like the
   write side (writeGate.ts), with the same roots plus what a
   read needs on top:

   - a file the user picked in this process: the open-files
     dialog (fs:pick-files) or a drop onto the window (the
     preload reports the path of the dropped File), exact
     path only;
   - a file attached to a persisted session (main's own
     store), exact path only;
   - a path inside a work folder: one the folder dialog
     returned in this process (fs:pick-folder, projects:pick)
     or a session/project folder of the persisted state, the
     root itself included (fs:list-folder lists it), never
     inside its .purr folder;
   - a path inside purr's own userData areas: the skills,
     models and engines folders (never purr-data.json or
     memory.json, which hold the API keys and the facts).

   Containment is checked on the real file system
   (realPathWithin, safety domain): traversal is resolved
   first, and a symlink below a root that points out of it
   is refused. No electron import: the roots come in.
   ============================================================ */
import { promises as fsp, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { crossesProtected, firstSegmentBelow, isPurrSegment, realPathWithin } from '../../safety/index'

/** Row 62 review: each protected folder lexically and, when it exists, by
    its real path (a home reached through a symlinked /home still matches). */
function withRealPaths(list: readonly string[]): string[] {
  const out = new Set<string>()
  for (const p of list) {
    if (typeof p !== 'string' || !isAbsolute(p)) continue
    out.add(resolve(p))
    try {
      out.add(realpathSync(p))
    } catch {
      /* missing: the lexical entry is enough */
    }
  }
  return [...out]
}

/** At most this many picked/dropped files are remembered (oldest dropped). */
const MAX_APPROVED_FILES = 500

export interface ReadRoots {
  /** work/project folders of the persisted state */
  workRoots: readonly unknown[]
  /** files attached to persisted sessions */
  files: readonly unknown[]
  /** purr's own userData areas (skills, models, engines) */
  dataRoots: readonly unknown[]
  /** row 62 review: the protected folders (memory domain's
      protectedFolders()); a work root never reaches into one that lies
      below it, by the lexical or the real path */
  protectedPaths?: readonly string[]
}

export class ReadGate {
  private readonly files: string[] = []
  private readonly roots = new Set<string>()

  /** A file the open dialog returned or the user dropped. */
  approveFile(p: unknown): void {
    if (typeof p !== 'string' || !isAbsolute(p)) return
    const abs = resolve(p)
    if (this.files.includes(abs)) return
    this.files.push(abs)
    if (this.files.length > MAX_APPROVED_FILES) this.files.shift()
  }

  /** A folder the folder dialog returned (work folder, project folder). */
  approveRoot(p: unknown): void {
    if (typeof p !== 'string' || !isAbsolute(p)) return
    this.roots.add(resolve(p))
  }

  async allows(p: unknown, roots: ReadRoots): Promise<boolean> {
    if (typeof p !== 'string' || p === '' || !isAbsolute(p)) return false
    const abs = resolve(p)
    // exact files: the user chose this very path
    if (this.files.includes(abs)) return true
    for (const f of roots.files) if (typeof f === 'string' && isAbsolute(f) && resolve(f) === abs) return true
    // work folders: inside (or the folder itself), never its .purr
    const work = [...this.roots]
    for (const r of roots.workRoots) if (typeof r === 'string' && isAbsolute(r)) work.push(resolve(r))
    // a folder shared by many sessions is checked once (realpath per root)
    const prot = roots.protectedPaths && roots.protectedPaths.length > 0 ? withRealPaths(roots.protectedPaths) : []
    let realAbs: string | null | undefined
    for (const root of new Set(work)) {
      if (isPurrSegment(firstSegmentBelow(root, abs))) continue
      if (prot.length > 0) {
        if (crossesProtected(root, abs, prot)) continue
        if (realAbs === undefined) realAbs = await fsp.realpath(abs).catch(() => null)
        if (realAbs !== null) {
          const realRoot = await fsp.realpath(root).catch(() => root)
          if (crossesProtected(realRoot, realAbs, prot)) continue
        }
      }
      if (await realPathWithin(root, abs)) return true
    }
    // purr's own data areas
    for (const r of roots.dataRoots) {
      if (typeof r === 'string' && isAbsolute(r) && await realPathWithin(resolve(r), abs)) return true
    }
    return false
  }
}

/** The process-wide gate the IPC wiring uses. */
export const readGate = new ReadGate()

/** The refusal every gated read channel throws (the path cut at 160 chars). */
export function readRefusal(p: unknown): Error {
  return new Error(`Read refused: not a file you picked and not inside a work folder: ${String(p).slice(0, 160)}`)
}
