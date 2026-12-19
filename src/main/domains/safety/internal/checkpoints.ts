/* ============================================================
   Row 10 (continuity design §4 + §4.5): checkpoints and
   undo. One RunCheckpoint per run; created lazily on the first
   mutation, so a read-only run writes nothing. The manifest lives
   under <workFolder>/.purr/undo/<runId>/ with numbered backups,
   never model-named. undoRun applies the entries in reverse order
   and re-validates every manifest path against the work folder:
   the manifest is a file on disk and may have been edited. Undo
   never destroys data: changed-after-the-run files are skipped,
   created files are moved into the undo folder, never deleted.
   Only node:fs, node:path and node:crypto; importable from
   scripts/test-continuity.mjs without electron.
   ============================================================ */
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { UndoResult } from '../../../../shared/contracts/agent'
import { RUN_ID_PATTERN, UNDO_DIR, UNDO_MAX_FILE_BYTES, type UndoEntry, type UndoManifest, ensurePurrGitignore, isEscape } from './undoPaths'
import { type FilesChangedRow, countLines, diffRunFile, lineDiffCounts } from './runDiff'
export { PURR_GITIGNORE_CONTENT, PURR_GITIGNORE_NAME, RUN_ID_PATTERN, UNDO_DIR, UNDO_KEEP_RUNS, UNDO_MAX_FILE_BYTES, ensurePurrGitignore, isInternalPath, isPurrSegment, undoDir } from './undoPaths'
export type { UndoEntry, UndoManifest } from './undoPaths'
export { diffRunFile, lineDiffCounts, readRunFile, unifiedDiffText } from './runDiff'
export type { FilesChangedRow } from './runDiff'
export { pruneUndo, undoRun } from './undoRun'

// The UndoResult contract travels in src/shared/agent.ts (the preload and the
// renderer need it without node); re-exported here so checkpoints.ts owns the
// plan §4.1 surface.
export type { UndoResult }

/**
 * One per run. beforeWrite snapshots the current file (or notes 'create'),
 * afterWrite hashes what is on disk AFTER the write attempt even when the
 * write threw (§4.5 item 2), recordMove notes a successful move/rename and
 * markShell flags the run. commit() writes manifest.json atomically (temp +
 * rename, like store.ts); the calls are serialized (one promise chain per
 * checkpoint) so a tool still running after the loop's 30 s call timeout can
 * record late without corrupting the manifest.
 */
export class RunCheckpoint {
  private readonly workRoot: string
  private readonly runId: string
  private readonly manifest: UndoManifest
  private shellRan = false
  private chain: Promise<void> = Promise.resolve()
  private dirsEnsured = false

  constructor(workFolder: string, runId: string) {
    // the runId is the folder name on disk: an id that could escape it (or
    // name a file) never reaches the filesystem (§7)
    if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
      throw new Error(`Invalid run id for a checkpoint: ${String(runId).slice(0, 60)}`)
    }
    this.workRoot = resolve(workFolder)
    this.runId = runId
    this.manifest = { version: 1, runId, createdAt: Date.now(), entries: [], shellRan: false }
  }

  get hasEntries(): boolean {
    return this.manifest.entries.length > 0
  }

  /** Whether the run spawned a shell command (the loop reads it for the
      shellRan field of every terminal event, §4.5 item 3). */
  get didRunShell(): boolean {
    return this.shellRan
  }

  /** The relative '/'-separated path of an absolute path inside the work folder. */
  private relPath(absPath: string): string {
    const rel = relative(this.workRoot, resolve(absPath))
    if (rel === '' || isEscape(rel) || isAbsolute(rel)) {
      throw new Error(`checkpoint path outside the work folder: ${String(absPath).slice(0, 120)}`)
    }
    return rel.split(sep).join('/')
  }

  /** The newest write entry (edit or create) for a relative path, if any
      (§4.2: no second backup). Move entries have no single path and never
      match a write. */
  private entryFor(rel: string): UndoEntry | undefined {
    for (let i = this.manifest.entries.length - 1; i >= 0; i--) {
      const e = this.manifest.entries[i]
      if (e.op !== 'move' && e.path === rel) return e
    }
    return undefined
  }

  /**
   * Before edit_file / write_report: copies the current file to
   * files/<n>.bak (numbered in entry order), or notes 'create' when the file
   * does not exist yet. Throws when the snapshot cannot be saved (disk full,
   * file over UNDO_MAX_FILE_BYTES): the tool then does not write (§4.2). A
   * file already snapshotted in this run is not snapshotted again, so undo
   * returns it to its state before the run, not before the last edit.
   */
  async beforeWrite(absPath: string): Promise<void> {
    const rel = this.relPath(absPath)
    if (this.entryFor(rel)) return
    const abs = resolve(this.workRoot, rel)
    let st: { isFile(): boolean; size: number } | null = null
    try {
      st = await fs.stat(abs)
    } catch {
      st = null
    }
    if (st !== null && st.isFile()) {
      if (st.size > UNDO_MAX_FILE_BYTES) {
        throw new Error(`the file is larger than the undo checkpoint limit (${UNDO_MAX_FILE_BYTES / (1024 * 1024)} MB)`)
      }
      const backup = `files/${this.manifest.entries.length + 1}.bak`
      await this.ensureDirs()
      await fs.copyFile(abs, join(this.dir(), backup))
      // row 55 (audit zone 1, F2): the hash of the backup as written, so undo
      // can tell a backup changed after the run from the genuine pre-run file
      const sha256Backup = createHash('sha256').update(await fs.readFile(join(this.dir(), backup))).digest('hex')
      this.manifest.entries.push({ op: 'edit', path: rel, backup, sha256After: '', sha256Backup })
    } else {
      this.manifest.entries.push({ op: 'create', path: rel, sha256After: '' })
    }
  }

  /**
   * After a successful write: records the sha256 of the new content. Runs
   * after the write attempt even when the write threw: it hashes what is on
   * disk then (§4.5 item 2). A create entry whose file does not exist is
   * dropped; a later write to a path already in the manifest updates that
   * entry's sha256After, never adds a second backup. Never throws.
   */
  async afterWrite(absPath: string): Promise<void> {
    let rel: string
    try {
      rel = this.relPath(absPath)
    } catch {
      return
    }
    const entry = this.entryFor(rel)
    if (!entry || entry.op === 'move') return
    let buf: Buffer
    try {
      buf = await fs.readFile(resolve(this.workRoot, rel))
    } catch {
      // the write threw and left nothing behind
      if (entry.op === 'create') {
        const i = this.manifest.entries.indexOf(entry)
        if (i >= 0) this.manifest.entries.splice(i, 1)
      }
      // an edit entry keeps an empty sha256After: undo then restores the
      // backup (the pre-run file), whatever the half-done write did
      return
    }
    entry.sha256After = createHash('sha256').update(buf).digest('hex')
  }

  /** After a successful move/rename. */
  async recordMove(fromAbs: string, toAbs: string): Promise<void> {
    const from = this.relPath(fromAbs)
    const to = this.relPath(toAbs)
    this.manifest.entries.push({ op: 'move', from, to })
  }

  /** Flags the run: undo restores tracked file operations only and says so
      when the run ran a shell command (decision 8). Called when the command
      was spawned, whatever its exit code (§4.5 item 5). */
  markShell(): void {
    this.shellRan = true
    this.manifest.shellRan = true
  }

  /** Row 48 part 9a: the run's changed files, built from the manifest (never
      from model text): one row per file with the added/removed line counts
      and a 'new'/'deleted'/'moved' tag. An edit row diffs the pre-run backup
      against the file as it is now; a create row counts the new file's lines;
      a move row carries the destination with the 'moved' tag. One row per
      path (a later write to the same path updates the entry, not the rows).
      Never throws: an unreadable file or backup counts as empty. */
  async describeChanges(): Promise<FilesChangedRow[]> {
    const rows: FilesChangedRow[] = []
    const seen = new Set<string>()
    for (const e of this.manifest.entries) {
      if (e.op === 'move') {
        if (seen.has(e.to)) continue
        seen.add(e.to)
        rows.push({ path: e.to, added: 0, removed: 0, tag: 'moved' })
        continue
      }
      if (seen.has(e.path)) continue
      seen.add(e.path)
      let current = ''
      try {
        current = await fs.readFile(join(this.workRoot, e.path), 'utf8')
      } catch {
        current = ''
      }
      if (e.op === 'create') {
        rows.push({ path: e.path, added: countLines(current), removed: 0, tag: 'new' })
        continue
      }
      // edit: the backup is the pre-run file, current the post-run one
      let backup = ''
      try {
        backup = await fs.readFile(join(this.dir(), e.backup), 'utf8')
      } catch {
        backup = ''
      }
      const d = lineDiffCounts(backup, current)
      rows.push({
        path: e.path,
        added: d.added,
        removed: d.removed,
        ...(backup.length > 0 && current.length === 0 ? { tag: 'deleted' as const } : {}),
      })
    }
    return rows
  }

  private dir(): string {
    return join(this.workRoot, UNDO_DIR, this.runId)
  }

  /** Row 48 part 9a: the unified diff text of one changed file of THIS run
      (the pre-run backup vs the file as it is now), for the 'Files changed'
      row's click. null when the run has no checkpoint for the path (or the
      entry is a move: moves carry no content diff). Never throws. */
  async diffFor(rel: string): Promise<string | null> {
    return diffRunFile(this.workRoot, this.runId, rel)
  }

  private async ensureDirs(): Promise<void> {
    if (this.dirsEnsured) return
    await fs.mkdir(join(this.dir(), 'files'), { recursive: true })
    await ensurePurrGitignore(this.workRoot) // row 47 part 3
    this.dirsEnsured = true
  }

  /** Writes manifest.json atomically (temp + rename, like store.ts). */
  commit(): Promise<void> {
    // §4.5 item 2: one promise chain per checkpoint; a failed write never
    // blocks the next one (the caller receives its own error)
    this.chain = this.chain.then(() => this.writeManifest())
    return this.chain
  }

  private async writeManifest(): Promise<void> {
    const dir = this.dir()
    await fs.mkdir(dir, { recursive: true })
    await ensurePurrGitignore(this.workRoot) // row 47 part 3
    const file = join(dir, 'manifest.json')
    const body = JSON.stringify(this.manifest, null, 2)
    const tmp = join(dir, `manifest.tmp-${process.pid}`)
    await fs.writeFile(tmp, body, 'utf8')
    await fs.rename(tmp, file)
  }
}
