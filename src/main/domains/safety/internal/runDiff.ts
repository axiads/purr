/* Refactor C2: the changed-files summary of a run (row 48 part 9a), moved verbatim from checkpoints.ts. */
import { promises as fs } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { type UndoManifest, undoDir } from './undoPaths'

/* ---------------- row 48 part 9a: the changed-files summary ---------------- */

/** Owner 2026-12-19: the largest file the canvas is handed (the canvas's
    own artifact cap; a bigger file says so instead of loading). */
export const RUN_FILE_MAX_BYTES = 512 * 1024

/** Owner 2026-12-19: the current text of one file a run created or edited,
    for the canvas of a folder-less chat (there is no Explorer or editor
    there). Only a path the run's own manifest records (create or edit,
    never a move or a delete), contained in the run root even through
    symlinks, as text (no NUL byte) and under RUN_FILE_MAX_BYTES. Never
    throws; the reason comes back in plain words. */
export async function readRunFile(workFolder: string, runId: string, rel: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  try {
    const manifest = JSON.parse(await fs.readFile(join(undoDir(workFolder, runId), 'manifest.json'), 'utf8')) as UndoManifest
    const entries = Array.isArray(manifest?.entries) ? manifest.entries : []
    const e = [...entries].reverse().find((x) => x && x.op !== 'move' && x.path === rel)
    if (!e || (e.op !== 'create' && e.op !== 'edit')) return { ok: false, error: 'This run did not write that file.' }
    if (isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return { ok: false, error: 'This run did not write that file.' }
    const root = await fs.realpath(resolve(workFolder))
    let real: string
    try {
      real = await fs.realpath(join(root, rel))
    } catch {
      return { ok: false, error: 'The file is no longer there.' }
    }
    if (real !== root && !real.startsWith(root + sep)) return { ok: false, error: 'This run did not write that file.' }
    const st = await fs.stat(real)
    if (!st.isFile()) return { ok: false, error: 'That is not a file.' }
    if (st.size > RUN_FILE_MAX_BYTES) return { ok: false, error: 'The file is too large for the canvas.' }
    const text = await fs.readFile(real, 'utf8')
    if (text.includes('\u0000')) return { ok: false, error: 'The canvas shows text files only.' }
    return { ok: true, text }
  } catch {
    return { ok: false, error: 'The file could not be read.' }
  }
}

/** Row 48 part 9a: the unified diff text of one changed file of a run, read
    from the manifest on disk (works after a restart, like undoRun). The
    pre-run backup is the '-' side, the current file the '+' side. null when
    the run has no checkpoint for the path (or the entry is a move: moves
    carry no single path). Never throws. */
export async function diffRunFile(workFolder: string, runId: string, rel: string): Promise<string | null> {
  const dir = undoDir(workFolder, runId)
  let manifest: UndoManifest
  try {
    manifest = JSON.parse(await fs.readFile(join(dir, 'manifest.json'), 'utf8')) as UndoManifest
  } catch {
    return null
  }
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : []
  const e = [...entries].reverse().find((x) => x && x.op !== 'move' && x.path === rel)
  if (!e || e.op === 'move') return null
  // containment: rel is work-folder-relative and never escapes it
  // row 78: both separators (a Windows manifest or IPC value may carry \\)
  if (isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return null
  let current = ''
  try {
    current = await fs.readFile(join(resolve(workFolder), rel), 'utf8')
  } catch {
    current = ''
  }
  if (e.op === 'create') return null // every line is new; the editor tab shows the file itself
  let backup = ''
  const backupRel = e.op === 'edit' ? e.backup : ''
  if (backupRel && !isAbsolute(backupRel) && !backupRel.split(/[\\/]/).includes('..')) {
    try {
      backup = await fs.readFile(join(dir, backupRel), 'utf8')
    } catch {
      backup = ''
    }
  }
  return unifiedDiffText(backup, current)
}

/** Row 48 part 9a: the unified diff text between two file contents
    (display-grade: the common prefix/suffix lines are trimmed, the two
    middles are diffed with a bounded LCS walk; beyond the cell budget the
    middles go out as one plain block). The format is what highlight.ts's
    diff scanner colours ('-' lines --bad, '+' lines --ok). Never throws. */
export function unifiedDiffText(before: string, after: string): string {
  const a = splitContentLines(before)
  const b = splitContentLines(after)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  if (midA.length === 0 && midB.length === 0) return ''
  const out: string[] = [`@@ -${pre + 1},${midA.length} +${pre + 1},${midB.length} @@`]
  const LCS_CELL_BUDGET = 4_000_000
  if (midA.length * midB.length > LCS_CELL_BUDGET) {
    // too big for the LCS table: one plain block (all removed, then all added)
    for (const l of midA) out.push(`-${l}`)
    for (const l of midB) out.push(`+${l}`)
    return out.join('\n')
  }
  const n = midA.length
  const m = midB.length
  const w = m + 1
  const dp = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = midA[i] === midB[j]
        ? dp[(i + 1) * w + (j + 1)] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)])
    }
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      out.push(` ${midA[i]}`)
      i++
      j++
    } else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
      out.push(`-${midA[i]}`)
      i++
    } else {
      out.push(`+${midB[j]}`)
      j++
    }
  }
  while (i < n) { out.push(`-${midA[i]}`); i++ }
  while (j < m) { out.push(`+${midB[j]}`); j++ }
  return out.join('\n')
}

/** One row of the run's 'Files changed' block (the done event carries them). */
export interface FilesChangedRow {
  /** work-folder-relative, '/'-separated */
  path: string
  added: number
  removed: number
  tag?: 'new' | 'deleted' | 'moved'
}

/** The lines of a file content: split on '\n', a trailing empty line
    (the file ends with a newline) does not count. One splitter for the line
    count AND the +/- counts AND the diff text, so a newline-terminated file
    never shows a phantom empty line (row 48 part 9a). */
function splitContentLines(content: string): string[] {
  if (content.length === 0) return []
  const lines = content.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** The line count of a file content: split on '\n', a trailing empty line
    (the file ends with a newline) does not count. */
export function countLines(content: string): number {
  return splitContentLines(content).length
}

/**
 * Added/removed line counts between two contents (row 48 part 9a). Cheap and
 * display-grade: the common prefix and suffix lines are trimmed, then the two
 * middles are matched as multisets - a line kept in the middle counts for
 * both sides, the rest are added (only in the new middle) or removed (only in
 * the old middle). Never used for undo (the backup files are), only for the
 * +/- counts the 'Files changed' block shows.
 */
export function lineDiffCounts(before: string, after: string): { added: number; removed: number } {
  const a = splitContentLines(before)
  const b = splitContentLines(after)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  const pool = new Map<string, number>()
  for (const l of midB) pool.set(l, (pool.get(l) ?? 0) + 1)
  let removed = 0
  for (const l of midA) {
    const c = pool.get(l) ?? 0
    if (c > 0) pool.set(l, c - 1)
    else removed++
  }
  let added = 0
  for (const c of pool.values()) added += c
  return { added, removed }
}
