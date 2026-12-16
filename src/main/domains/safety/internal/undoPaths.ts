/* Refactor C2: the undo folder layout, manifest shape and path helpers (plan section 4.1), moved verbatim from checkpoints.ts. */
import { promises as fs } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Relative to the work folder (plan §4.1). */
export const UNDO_DIR = join('.purr', 'undo')
export const UNDO_KEEP_RUNS = 20
export const UNDO_MAX_FILE_BYTES = 5 * 1024 * 1024
export const RUN_ID_PATTERN = /^run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Paths are relative to the work folder, '/'-separated; backups are numbered, never model-named. */
export type UndoEntry =
  // row 55 (audit zone 1, F2): sha256Backup is the hash of the backup copy,
  // checked by undo before restoring; absent in manifests written before it
  | { op: 'edit'; path: string; backup: string; sha256After: string; sha256Backup?: string }    // edit_file, write_report over an existing file
  | { op: 'create'; path: string; sha256After: string }                  // write_report creating a file
  | { op: 'move'; from: string; to: string }                             // move_file, rename_file

export interface UndoManifest {
  version: 1
  runId: string
  createdAt: number
  entries: UndoEntry[]        // in execution order
  shellRan: boolean
  undoneAt?: number
}
/** Row 47 part 3: the content of <workFolder>/.purr/.gitignore. Row 57
    part 1 (owner decision 2026-12-16): the local state stays ignored (undo
    snapshots and anything else purr writes there, this file included), but
    the project-level files can be committed: instructions.md and the
    project skills under skills/. A bare `*` matches at every level, so the
    folder skills/ and everything below it need their own negations
    (verified with git check-ignore in scripts/test-owner-decisions.mjs).
    The user's own .gitignore is never touched. */
export const PURR_GITIGNORE_NAME = '.gitignore'
export const PURR_GITIGNORE_CONTENT = '*\n!instructions.md\n!skills/\n!skills/**\n'
/** Row 57 part 1: the exact content purr wrote before row 57. A file that
    still holds exactly this is purr's own and is upgraded in place; any
    other content is the user's and is left alone. */
export const PURR_GITIGNORE_OLD_CONTENTS: readonly string[] = ['*\n']

/**
 * Row 47 part 3: writes <workFolder>/.purr/.gitignore when it is missing.
 * Called whenever purr writes under .purr/ (a checkpoint's folders, its
 * manifest, an undo's removed/ folder), so a new .purr/ gets it at creation
 * and an existing one on the next write. A missing file is created with an
 * exclusive create; row 57 part 1: an existing file that is exactly purr's
 * old content ('*') is upgraded to the current one, any other existing
 * content (a user edit) is never overwritten. Best-effort: a failure here
 * never fails the write that called it.
 */
export async function ensurePurrGitignore(workFolder: string): Promise<void> {
  const purrDir = join(resolve(workFolder), '.purr')
  const file = join(purrDir, PURR_GITIGNORE_NAME)
  try {
    await fs.mkdir(purrDir, { recursive: true })
    await fs.writeFile(file, PURR_GITIGNORE_CONTENT, { encoding: 'utf8', flag: 'wx' })
    return
  } catch {
    // EEXIST (already there) or an unwritable folder: maybe an upgrade below
  }
  try {
    const st = await fs.lstat(file)
    if (!st.isFile() || st.size > 64) return
    const current = await fs.readFile(file, 'utf8')
    if (PURR_GITIGNORE_OLD_CONTENTS.includes(current)) await fs.writeFile(file, PURR_GITIGNORE_CONTENT, 'utf8')
  } catch {
    // unreadable or unwritable: left as it is
  }
}

/** <workFolder>/.purr/undo/<runId> */
export function undoDir(workFolder: string, runId: string): string {
  return join(resolve(workFolder), UNDO_DIR, runId)
}

/** Row 55 (audit zone 1, F3): true for a path segment that names the purr
    internal folder on SOME file system: compared case-insensitively (macOS
    and Windows volumes are case-insensitive by default, so `.PURR` IS
    `.purr` there) and with trailing dots and spaces dropped (Windows strips
    them, so `.purr.` opens `.purr`). On a case-sensitive volume this also
    refuses a folder literally named `.PURR`, an exotic name worth losing. */
export function isPurrSegment(seg: string): boolean {
  return seg.replace(/[. ]+$/, '').toLowerCase() === '.purr'
}

/** True for <workFolder>/.purr itself and everything under it (§4.5 item 1).
    Row 55 (F3): the first segment below the work folder is matched with
    isPurrSegment, so `.PURR/undo` is internal too. */
export function isInternalPath(workFolder: string, absPath: string): boolean {
  const workRoot = resolve(workFolder)
  const abs = resolve(absPath)
  const rel = relative(workRoot, abs)
  if (rel === '' || isEscape(rel) || isAbsolute(rel)) return false
  const first = rel.split(sep)[0] ?? ''
  return isPurrSegment(first)
}

export function isEscape(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`)
}

export function isInsideLike(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep)
}
