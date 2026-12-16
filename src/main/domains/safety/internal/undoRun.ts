/* Refactor C2: undo of a run and pruning of old checkpoints, moved verbatim from checkpoints.ts. */
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { RM_RETRY } from '../../../lib/fsRetry'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import type { UndoResult } from '../../../../shared/contracts/agent'
import { RUN_ID_PATTERN, UNDO_DIR, UNDO_KEEP_RUNS, type UndoEntry, type UndoManifest, ensurePurrGitignore, isInsideLike, isInternalPath, undoDir } from './undoPaths'

/* ---------------- undo ---------------- */

/** The manifest of a run folder, validated; null when missing or malformed. */
function parseManifest(raw: unknown, runId: string): UndoManifest | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  if (m.version !== 1 || m.runId !== runId) return null
  if (typeof m.createdAt !== 'number' || !Number.isFinite(m.createdAt)) return null
  if (!Array.isArray(m.entries)) return null
  const entries: UndoEntry[] = []
  for (const e of m.entries) {
    if (!e || typeof e !== 'object') return null
    const o = e as Record<string, unknown>
    if (o.op === 'edit') {
      if (typeof o.path !== 'string' || typeof o.backup !== 'string' || typeof o.sha256After !== 'string') return null
      if (o.sha256Backup !== undefined && typeof o.sha256Backup !== 'string') return null
      entries.push({
        op: 'edit', path: o.path, backup: o.backup, sha256After: o.sha256After,
        ...(typeof o.sha256Backup === 'string' ? { sha256Backup: o.sha256Backup } : {}),
      })
    } else if (o.op === 'create') {
      if (typeof o.path !== 'string' || typeof o.sha256After !== 'string') return null
      entries.push({ op: 'create', path: o.path, sha256After: o.sha256After })
    } else if (o.op === 'move') {
      if (typeof o.from !== 'string' || typeof o.to !== 'string') return null
      entries.push({ op: 'move', from: o.from, to: o.to })
    } else {
      return null
    }
  }
  const manifest: UndoManifest = {
    version: 1,
    runId,
    createdAt: m.createdAt,
    entries,
    shellRan: m.shellRan === true,
  }
  if (typeof m.undoneAt === 'number' && Number.isFinite(m.undoneAt)) manifest.undoneAt = m.undoneAt
  return manifest
}

/** Restores a backup over the target: mkdir parents, temp + rename. */
async function restoreFile(backupAbs: string, targetAbs: string): Promise<void> {
  await fs.mkdir(dirname(targetAbs), { recursive: true })
  const tmp = `${targetAbs}.undo-tmp-${process.pid}`
  await fs.copyFile(backupAbs, tmp)
  await fs.rename(tmp, targetAbs)
}

/** A path that does not collide with what is already in removed/. */
async function uniquePath(target: string): Promise<string> {
  if (!(await exists(target))) return target
  // the extension of the file name only: a dot elsewhere in the path (the
  // .purr folder itself) must never split the candidate outside removed/
  const ext = extname(basename(target))
  const stem = target.slice(0, target.length - ext.length)
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem}-${n}${ext}`
    if (!(await exists(candidate))) return candidate
  }
  return `${target}.${Date.now()}`
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function sha256OfFile(abs: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await fs.readFile(abs)).digest('hex')
  } catch {
    return null
  }
}

/**
 * Applies one run's entries in REVERSE order (plan §4.3). Every path from the
 * manifest is resolved against the work folder and refused when it leaves it
 * or points into .purr/ (skipped, never applied): the manifest is a file on
 * disk and may have been edited. Undo never overwrites a file changed after
 * the run (skipped, reported) and never deletes (created files move into the
 * run's undo folder). ok is true when the request was processed, even with
 * skipped entries. Throws on an invalid runId, before any fs access (§4.5).
 */
export async function undoRun(workFolder: string, runId: string): Promise<UndoResult> {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Invalid run id: ${String(runId).slice(0, 60)}`)
  }
  const refusal = (error: string): UndoResult => ({ ok: false, restored: 0, skipped: [], shellNotReverted: false, error })
  const dir = undoDir(workFolder, runId)
  let manifest: UndoManifest | null = null
  try {
    manifest = parseManifest(JSON.parse(await fs.readFile(join(dir, 'manifest.json'), 'utf8')), runId)
  } catch {
    manifest = null
  }
  if (manifest === null) return refusal('No undo record for this run.')
  if (manifest.undoneAt !== undefined) return refusal('This run was already undone.')
  // row 47 part 3: an undo writes under .purr/ too (removed/, the manifest)
  await ensurePurrGitignore(workFolder)

  const workRoot = resolve(workFolder)
  const removedDir = join(dir, 'removed')
  let restored = 0
  // the <n> of removed/<n>-<basename> (§4.3): the order in which files are
  // moved into removed/ during this undo, not the entry index, so the
  // numbers never gap when only some entries are creates
  let removedCount = 0
  const skipped: { path: string; reason: string }[] = []

  /** Resolves a manifest path against the work folder; null when it leaves
      the work folder or lands in the purr internal folder. */
  const inside = (rel: unknown): string | null => {
    if (typeof rel !== 'string' || rel === '' || isAbsolute(rel)) return null
    const abs = resolve(workRoot, rel)
    if (!isInsideLike(workRoot, abs)) return null
    if (isInternalPath(workRoot, abs)) return null
    return abs
  }

  for (let i = manifest.entries.length - 1; i >= 0; i--) {
    const entry = manifest.entries[i]
    try {
      if (entry.op === 'edit') {
        const abs = inside(entry.path)
        if (abs === null) { skipped.push({ path: String(entry.path).slice(0, 120), reason: 'outside the work folder' }); continue }
        // the backup must live inside this run's undo folder, never anywhere
        // else (the manifest may have been edited to point at a foreign file)
        const backupAbs = typeof entry.backup === 'string' && entry.backup !== '' && !isAbsolute(entry.backup)
          ? resolve(dir, entry.backup)
          : null
        if (backupAbs === null || !isInsideLike(dir, backupAbs)) {
          skipped.push({ path: entry.path, reason: 'backup outside the undo folder' })
          continue
        }
        if (!(await exists(backupAbs))) { skipped.push({ path: entry.path, reason: 'backup missing' }); continue }
        // row 55 (audit zone 1, F2): a backup whose content no longer matches
        // the hash taken when it was saved is never restored (a recursive
        // shell command can reach .purr/undo past the lexical argv gate);
        // the user's file stays as it is and the entry is reported skipped
        if (entry.sha256Backup !== undefined && (await sha256OfFile(backupAbs)) !== entry.sha256Backup) {
          skipped.push({ path: entry.path, reason: 'backup changed after the run' })
          continue
        }
        const current = await sha256OfFile(abs)
        if (current !== null && current !== entry.sha256After) {
          // §4.3: content differs -> skip, the external content stays
          skipped.push({ path: entry.path, reason: 'changed after the run' })
          continue
        }
        // content matches (or the file is missing: the backup recreates the
        // pre-run file, nothing is overwritten)
        await restoreFile(backupAbs, abs)
        restored++
      } else if (entry.op === 'create') {
        const abs = inside(entry.path)
        if (abs === null) { skipped.push({ path: String(entry.path).slice(0, 120), reason: 'outside the work folder' }); continue }
        const current = await sha256OfFile(abs)
        if (current === null) {
          // §4.3: file missing -> counted as done ('already removed')
          restored++
          continue
        }
        if (current !== entry.sha256After) {
          skipped.push({ path: entry.path, reason: 'changed after the run' })
          continue
        }
        // §4.3: move into removed/<n>-<basename>, NEVER deleted
        await fs.mkdir(removedDir, { recursive: true })
        removedCount += 1
        const target = await uniquePath(join(removedDir, `${removedCount}-${basename(entry.path)}`))
        await fs.rename(abs, target)
        restored++
      } else {
        // move
        const fromAbs = inside(entry.from)
        const toAbs = inside(entry.to)
        if (fromAbs === null || toAbs === null) {
          skipped.push({ path: String(entry.to ?? entry.from).slice(0, 120), reason: 'outside the work folder' })
          continue
        }
        const toExists = await exists(toAbs)
        const fromExists = await exists(fromAbs)
        if (!toExists) { skipped.push({ path: entry.to, reason: 'moved or deleted after the run' }); continue }
        if (fromExists) { skipped.push({ path: entry.from, reason: 'original path is taken' }); continue }
        // rename back, parent folders recreated (§4.3)
        await fs.mkdir(dirname(fromAbs), { recursive: true })
        await fs.rename(toAbs, fromAbs)
        restored++
      }
    } catch (e) {
      // one broken entry never sinks the whole undo; it is reported skipped
      skipped.push({
        path: String(entry.op === 'move' ? entry.to : entry.path).slice(0, 120),
        reason: e instanceof Error ? e.message : String(e),
      })
    }
  }

  manifest.undoneAt = Date.now()
  // the manifest is written back atomically so a second undo is refused
  const body = JSON.stringify(manifest, null, 2)
  const tmp = join(dir, `manifest.tmp-${process.pid}`)
  await fs.writeFile(tmp, body, 'utf8')
  await fs.rename(tmp, join(dir, 'manifest.json'))

  return { ok: true, restored, skipped, shellNotReverted: manifest.shellRan === true }
}

/**
 * Keeps the newest `keep` run folders by createdAt and removes the rest
 * (plan §4.2). Only folders matching RUN_ID_PATTERN under .purr/undo/ are
 * touched; a folder without a readable manifest sorts by its mtime. Never throws.
 */
export async function pruneUndo(workFolder: string, keep: number = UNDO_KEEP_RUNS): Promise<void> {
  const root = join(resolve(workFolder), UNDO_DIR)
  let names: string[]
  try {
    names = await fs.readdir(root)
  } catch {
    return
  }
  const folders: { name: string; createdAt: number }[] = []
  for (const name of names) {
    if (!RUN_ID_PATTERN.test(name)) continue
    const dirPath = join(root, name)
    let isDir = false
    let mtimeMs = 0
    try {
      const st = await fs.stat(dirPath)
      isDir = st.isDirectory()
      mtimeMs = st.mtimeMs
    } catch {
      continue
    }
    if (!isDir) continue
    // row 10 review: a folder without a readable manifest sorts by its own
    // mtime - a run of another session in the same folder that has taken its
    // first backup but not yet committed is new, never pruned as the oldest
    let createdAt = mtimeMs
    try {
      const m = JSON.parse(await fs.readFile(join(dirPath, 'manifest.json'), 'utf8')) as { createdAt?: unknown }
      if (m && typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)) createdAt = m.createdAt
    } catch {
      // unreadable or absent manifest: sorts by the folder's mtime
    }
    folders.push({ name, createdAt })
  }
  folders.sort((a, b) => b.createdAt - a.createdAt)
  for (const f of folders.slice(Math.max(0, keep))) {
    await fs.rm(join(root, f.name), { recursive: true, force: true, ...RM_RETRY }).catch(() => undefined)
  }
}
