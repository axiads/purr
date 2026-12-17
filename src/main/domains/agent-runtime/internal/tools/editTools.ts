/* Refactor C2: edit_file (single and multi-edit), moved verbatim from tools.ts. */
import { promises as fs } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { assertSafePath, extOf, writeFileContent } from '../../../documents/index'
import { resolveContainedPath, type ContainmentContext } from '../../../safety/index'
import { type RunCheckpoint } from '../../../safety/index'
import { isBinaryExt } from '../../../documents/index'
import { EDIT_FILE_MAX_BYTES, TEXT_FILE_EXT, type ToolResult, argString, assertNoSymlinkBelowInCode } from './common'

/* ---------------- row 05: edit_file ---------------- */
/* Deterministic in-place edit of ONE text file inside the work folder.
   oldText/newText are read raw (checked-before-launch (d)): no trim, no
   regex. The occurrence count is overlapping (indexOf from the previous hit
   + 1); the replace is a slice, never String.prototype.replace with a string
   (it would expand $& / $1 inside newText). Every refusal leaves the file
   untouched. Row 42 part 21: the same tool also takes the multi-edit form
   {"edits": [{path, oldText, newText}, ...]} (at most EDIT_FILE_MAX_EDITS),
   applied in order across one or several files, all-or-nothing. */

/** Row 42 part 21: the multi-edit cap the row names (max 20 edits). */
export const EDIT_FILE_MAX_EDITS = 20

/** Row 42 part 21: overlapping occurrence count (row 05 decision (d):
    indexOf from the previous hit + 1), shared by both edit forms. */
/** Row 78: a file with CRLF line endings (the Windows default of many
    editors, git autocrlf) never contains the LF-only oldText a model writes,
    so edit_file always failed there. When oldText is not found as given,
    the file uses CRLF and oldText carries bare LF line breaks, both texts
    are retried with CRLF breaks (newText too, so the file keeps one line
    ending). Otherwise the texts come back unchanged. Pure. */
export function adaptLineEndings(content: string, oldText: string, newText: string): { oldText: string; newText: string } {
  if (content.includes(oldText)) return { oldText, newText }
  if (!content.includes('\r\n') || !/(^|[^\r])\n/.test(oldText)) return { oldText, newText }
  const crlf = (t: string): string => t.replace(/\r?\n/g, '\r\n')
  return { oldText: crlf(oldText), newText: crlf(newText) }
}

function countOccurrences(content: string, needle: string): number {
  let count = 0
  let from = 0
  for (;;) {
    const hit = content.indexOf(needle, from)
    if (hit === -1) break
    count++
    from = hit + 1
  }
  return count
}

/** Row 42 part 21: strict UTF-8 decode (ignoreBOM keeps a leading BOM, row 05
    review 1) plus the NUL-byte refusal, shared by both edit forms; the
    messages are the row 05 ones, byte for byte. */
function decodeEditContent(buf: Buffer, name: string): string {
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf)
  } catch (e) {
    if (e instanceof TypeError) throw new Error(`edit_file only edits UTF-8 text; ${name} is not valid UTF-8, the file is left untouched`)
    throw e
  }
  // row 40: a NUL byte makes it binary even when it decodes as UTF-8
  if (content.includes('\u0000')) throw new Error(`edit_file refuses binary files: ${name} holds a NUL byte, the file is left untouched`)
  return content
}

export async function editFile(ctx: ContainmentContext, args: Record<string, unknown>, checkpoint?: RunCheckpoint): Promise<ToolResult> {
  if (!ctx.workFolder) throw new Error('edit_file needs a work folder; none is set')
  // row 42 part 21: the multi-edit form replaces the single one when present
  if (args['edits'] !== undefined) {
    if (!Array.isArray(args['edits'])) throw new Error('Invalid argument "edits": expected an array of {path, oldText, newText} objects')
    return await editFilesMulti(ctx, args['edits'], checkpoint)
  }
  const p = resolveContainedPath(argString(args, 'path'), ctx)
  assertSafePath(p)
  // decision (d): the resolved path must lie inside the work folder; an
  // attached file outside it is refused, exactly like write_report checks.
  const workRoot = resolve(ctx.workFolder)
  if (p !== workRoot && !p.startsWith(workRoot.endsWith(sep) ? workRoot : workRoot + sep)) {
    throw new Error(`Path rejected (outside the work folder): ${String(args['path']).slice(0, 120)}`)
  }
  // row 40 (containment): in code mode a path crossing a symlink is refused
  assertNoSymlinkBelowInCode(ctx, p, args['path'], 'edit_file')
  const ext = extOf(p)
  // row 40: code mode accepts ANY text file (binary still refused); the other
  // modes keep the .md/.csv/.txt/.json filter of row 05
  if (ctx.mode === 'code') {
    if (isBinaryExt(p)) throw new Error(`edit_file refuses binary files: .${ext || '?'}`)
  } else if (!TEXT_FILE_EXT.has(ext)) {
    throw new Error(`edit_file supports .md, .csv, .txt or .json files, got .${ext || '?'}`)
  }
  const st = await fs.stat(p)
  if (!st.isFile()) throw new Error(`Not a file: ${basename(p)}`)
  if (st.size > EDIT_FILE_MAX_BYTES) throw new Error(`File too large for edit_file (max ${EDIT_FILE_MAX_BYTES / (1024 * 1024)} MB)`)
  // decision (d): raw strings, NOT argString (which trims)
  let oldText = typeof args['oldText'] === 'string' ? args['oldText'] : null
  let newText = typeof args['newText'] === 'string' ? args['newText'] : null
  if (oldText === null) throw new Error('Missing or invalid argument "oldText"')
  if (newText === null) throw new Error('Missing or invalid argument "newText"')
  if (oldText.length === 0) throw new Error('edit_file refuses an empty "oldText"; the file is left untouched')
  // review 1: decode strictly (ignoreBOM keeps a leading BOM in the text, so
  // the write-back preserves it). A lossy 'utf8' read of a Latin-1/Windows-1250
  // file would turn every non-ASCII byte into U+FFFD and the write-back would
  // corrupt the whole file, not just the edited snippet. Row 42 part 21 moved
  // the decode + NUL checks into the shared decodeEditContent helper; the
  // messages are the same, byte for byte.
  const content = decodeEditContent(await fs.readFile(p), basename(p))
  // row 78: CRLF files take the model's LF text with CRLF breaks
  ;({ oldText, newText } = adaptLineEndings(content, oldText, newText))
  // decision (d): overlapping occurrence count
  const count = countOccurrences(content, oldText)
  if (count === 0) throw new Error(`oldText not found in ${basename(p)}; the file is left untouched`)
  if (count > 1) throw new Error(`oldText is not unique: ${count} occurrences; include more surrounding context`)
  const idx = content.indexOf(oldText)
  // slice-based replace: String.replace would expand $& / $1 inside newText
  const next = content.slice(0, idx) + newText + content.slice(idx + oldText.length)
  // decision (d): the new content is also capped at 1 MB
  const nextBytes = Buffer.byteLength(next, 'utf8')
  if (nextBytes > EDIT_FILE_MAX_BYTES) {
    throw new Error(`Edited content too large (max ${EDIT_FILE_MAX_BYTES / (1024 * 1024)} MB); the file is left untouched`)
  }
  // row 10 (§4.5 item 2): the snapshot is taken after every refusal check
  // above (oldText not found, wrong extension, too large), immediately before
  // the write, so a refused call records nothing
  if (checkpoint) {
    try {
      await checkpoint.beforeWrite(p)
    } catch (e) {
      // no checkpoint, no change (§4.2): the tool does not write
      throw new Error(`could not save an undo checkpoint: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  try {
    await writeFileContent(p, next)
  } finally {
    // afterWrite runs even when the write threw: it hashes what is on disk
    // then (the write is a plain fs.writeFile, it can fail half way)
    if (checkpoint) {
      await checkpoint.afterWrite(p).catch(() => undefined)
      await checkpoint.commit().catch(() => undefined)
    }
  }
  return { ok: true, observation: `Edited ${basename(p)}: replaced the single oldText occurrence; the file is now ${nextBytes} bytes.` }
}

/* ---------------- row 42 part 21: edit_file multi-edit ---------------- */
/* {"edits": [{path, oldText, newText}, ...]}: at most EDIT_FILE_MAX_EDITS
   edits, one or several files, applied IN ORDER - each oldText must occur
   exactly once in the file AS IT STANDS when that edit applies (earlier
   edits to the same file are already applied in memory). All-or-nothing:
   phase 1 computes every edit, any failure writes nothing and the message
   names the failing edit; phase 2 writes every file under ONE checkpoint
   (the run's undo covers them all). Containment per path is the single
   form's: resolveContainedPath, assertSafePath, the work-folder check, the
   code-mode symlink refusal, the extension/binary rules, the size cap. */

async function editFilesMulti(ctx: ContainmentContext, edits: unknown[], checkpoint?: RunCheckpoint): Promise<ToolResult> {
  if (!ctx.workFolder) throw new Error('edit_file needs a work folder; none is set')
  if (edits.length === 0) throw new Error('edit_file needs at least 1 edit in "edits"; nothing was written')
  if (edits.length > EDIT_FILE_MAX_EDITS) {
    throw new Error(`edit_file accepts at most ${EDIT_FILE_MAX_EDITS} edits, got ${edits.length}; nothing was written`)
  }
  const workRoot = resolve(ctx.workFolder)
  // phase 1: validate every edit and compute the new content in memory
  const states = new Map<string, string>() // resolved path -> the content as it stands
  // row 85 (F33): the bytes phase 1 read, compared again right before phase 2
  const originals = new Map<string, Buffer>()
  const order: string[] = []
  for (let i = 0; i < edits.length; i++) {
    const label = `edit #${i + 1}`
    const e = edits[i]
    if (e === null || typeof e !== 'object' || Array.isArray(e)) {
      throw new Error(`${label}: expected an object {path, oldText, newText}; nothing was written`)
    }
    const rec = e as Record<string, unknown>
    if (typeof rec['path'] !== 'string' || rec['path'].trim().length === 0) {
      throw new Error(`${label}: missing or invalid "path"; nothing was written`)
    }
    const rawPath = rec['path'] as string
    let oldText = typeof rec['oldText'] === 'string' ? rec['oldText'] : null
    let newText = typeof rec['newText'] === 'string' ? rec['newText'] : null
    if (oldText === null || newText === null) {
      throw new Error(`${label} (${rawPath.slice(0, 120)}): missing or invalid "oldText"/"newText"; nothing was written`)
    }
    if (oldText.length === 0) {
      throw new Error(`${label} (${rawPath.slice(0, 120)}): edit_file refuses an empty "oldText"; nothing was written`)
    }
    // the file-level checks, with the failing edit named in front
    let p: string
    try {
      p = resolveContainedPath(argString({ path: rawPath }, 'path'), ctx)
      assertSafePath(p)
      if (p !== workRoot && !p.startsWith(workRoot.endsWith(sep) ? workRoot : workRoot + sep)) {
        throw new Error(`Path rejected (outside the work folder): ${rawPath.slice(0, 120)}`)
      }
      // row 40 (containment): in code mode a path crossing a symlink is refused
      assertNoSymlinkBelowInCode(ctx, p, rawPath, 'edit_file')
      const ext = extOf(p)
      if (ctx.mode === 'code') {
        if (isBinaryExt(p)) throw new Error(`edit_file refuses binary files: .${ext || '?'}`)
      } else if (!TEXT_FILE_EXT.has(ext)) {
        throw new Error(`edit_file supports .md, .csv, .txt or .json files, got .${ext || '?'}`)
      }
      const st = await fs.stat(p)
      if (!st.isFile()) throw new Error(`Not a file: ${basename(p)}`)
      if (st.size > EDIT_FILE_MAX_BYTES) throw new Error(`File too large for edit_file (max ${EDIT_FILE_MAX_BYTES / (1024 * 1024)} MB)`)
    } catch (err) {
      throw new Error(`${label} (${rawPath.slice(0, 120)}): ${err instanceof Error ? err.message : String(err)}; nothing was written`)
    }
    let next = states.get(p)
    if (next === undefined) {
      try {
        const bytes = await fs.readFile(p)
        originals.set(p, bytes)
        next = decodeEditContent(bytes, basename(p))
      } catch (err) {
        throw new Error(`${label} (${rawPath.slice(0, 120)}): ${err instanceof Error ? err.message : String(err)}; nothing was written`)
      }
      order.push(p)
    }
    // row 78: CRLF files take the model's LF text with CRLF breaks
    ;({ oldText, newText } = adaptLineEndings(next, oldText, newText))
    // decision (d): exactly once in the file AS IT STANDS when this edit
    // applies (the earlier edits to the same file are already in `next`)
    const count = countOccurrences(next, oldText)
    if (count === 0) {
      throw new Error(`${label} (${rawPath.slice(0, 120)}): oldText not found in ${basename(p)}; nothing was written`)
    }
    if (count > 1) {
      throw new Error(`${label} (${rawPath.slice(0, 120)}): oldText is not unique: ${count} occurrences; include more surrounding context; nothing was written`)
    }
    const idx = next.indexOf(oldText)
    // slice-based replace: String.replace would expand $& / $1 inside newText
    next = next.slice(0, idx) + newText + next.slice(idx + oldText.length)
    const nextBytes = Buffer.byteLength(next, 'utf8')
    if (nextBytes > EDIT_FILE_MAX_BYTES) {
      throw new Error(`${label} (${rawPath.slice(0, 120)}): edited content too large (max ${EDIT_FILE_MAX_BYTES / (1024 * 1024)} MB); nothing was written`)
    }
    states.set(p, next)
  }
  // phase 2: every file is written; ONE checkpoint covers every file so the
  // run's Undo restores them all (row 10 §4.5: the snapshot is taken after
  // every refusal check above, immediately before the writes)
  if (checkpoint) {
    for (const p of order) {
      try {
        await checkpoint.beforeWrite(p)
      } catch (e) {
        // no checkpoint, no change (§4.2): the tool does not write
        throw new Error(`could not save an undo checkpoint: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
  // row 85 (F33): a file changed on disk since phase 1 read it (the user's
  // editor, another process) is never overwritten with content computed from
  // the stale read; all-or-nothing, so nothing is written then
  for (const p of order) {
    let now: Buffer | null = null
    try {
      now = await fs.readFile(p)
    } catch {
      now = null
    }
    if (now === null || !now.equals(originals.get(p) as Buffer)) {
      if (checkpoint) {
        for (const q of order) await checkpoint.afterWrite(q).catch(() => undefined)
        await checkpoint.commit().catch(() => undefined)
      }
      throw new Error(`${basename(p)} changed since edit_file read it; nothing was written, read it again and redo the edits`)
    }
  }
  try {
    for (const p of order) await writeFileContent(p, states.get(p) as string)
  } finally {
    // afterWrite runs even when a write threw: it hashes what is on disk then
    if (checkpoint) {
      for (const p of order) await checkpoint.afterWrite(p).catch(() => undefined)
      await checkpoint.commit().catch(() => undefined)
    }
  }
  const names = order.map((p) => basename(p)).join(', ')
  return {
    ok: true,
    observation: `Multi-edit applied: ${edits.length} edits across ${order.length} file(s) (${names}); one undo covers every file.`,
  }
}
