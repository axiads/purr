/* Refactor C2: the file-changing tools (move_file, rename_file, write_report, write_file), moved verbatim from tools.ts. */
import { promises as fs } from 'node:fs'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { assertSafePath, extOf, writeFileContent } from '../../../documents/index'
import { isSensitiveFileName, resolveContainedPath, type ContainmentContext } from '../../../safety/index'
import { isInternalPath, type RunCheckpoint } from '../../../safety/index'
import { isBinaryExt } from '../../../documents/index'
import { MAX_REPORT_BYTES, type ToolResult, WRITE_FILE_MAX_BYTES, argString, assertNoSymlinkBelowInCode, assertPortableNewName } from './common'

/** Row 10 review: a move or rename source must lie strictly inside the work
    folder - the work folder itself is never moved or renamed (rename_file "."
    would carry the whole folder out of it, with no undo record). */
function assertMovableSource(workRoot: string, abs: string, raw: unknown): void {
  if (abs === workRoot || !abs.startsWith(workRoot.endsWith(sep) ? workRoot : workRoot + sep)) {
    throw new Error(`Path rejected (outside the work folder): ${String(raw).slice(0, 120)}`)
  }
}

/** Row 10 review (no checkpoint, no change): fs.rename silently replaces an
    existing destination file, whose content no checkpoint holds, so undo
    could never bring it back. A taken destination is refused; the same file
    under another letter case (a case-only rename on a case-insensitive file
    system) is not a different file and stays allowed. */
async function assertDestinationFree(from: string, to: string, raw: unknown): Promise<void> {
  let dst: { ino: number; dev: number }
  try {
    dst = await fs.lstat(to)
  } catch {
    return
  }
  const src = await fs.lstat(from)
  if (src.ino === dst.ino && src.dev === dst.dev) return
  throw new Error(`Destination already exists: ${String(raw).slice(0, 120)}; nothing was moved (choose a free name)`)
}

export async function moveFile(ctx: ContainmentContext, args: Record<string, unknown>, checkpoint?: RunCheckpoint): Promise<ToolResult> {
  const from = resolveContainedPath(argString(args, 'from'), ctx)
  const to = resolveContainedPath(argString(args, 'to'), ctx)
  assertSafePath(from)
  assertSafePath(to)
  if (!ctx.workFolder) throw new Error('move_file needs a work folder; none is set')
  const workRoot = resolve(ctx.workFolder)
  // row 10 (§4.5 item 1): BOTH the source and the destination must lie inside
  // the work folder (an attached file outside it stays read-only, a move would
  // remove it from there), and neither may be the purr internal folder or
  // lie inside it, so every recordMove path is one undoRun accepts
  assertMovableSource(workRoot, from, args['from'])
  if (isInternalPath(ctx.workFolder, from)) throw new Error(`Path rejected (purr internal folder): ${String(args['from']).slice(0, 120)}`)
  if (to !== workRoot && !to.startsWith(workRoot.endsWith(sep) ? workRoot : workRoot + sep)) throw new Error(`Path rejected (destination outside the work folder): ${String(args['to']).slice(0, 120)}`)
  if (isInternalPath(ctx.workFolder, to)) throw new Error(`Path rejected (purr internal folder): ${String(args['to']).slice(0, 120)}`)
  // row 55 (audit zone 1, F1): containment is lexical; a source or a
  // destination through a symlinked folder would move a file across the
  // work-folder boundary (the row-40 rule of edit_file/write_file)
  assertNoSymlinkBelowInCode(ctx, from, args['from'], 'move_file')
  assertNoSymlinkBelowInCode(ctx, to, args['to'], 'move_file')
  // row 79 (O3): the destination name is one the model chose
  assertPortableNewName(workRoot, to)
  await fs.access(from)
  await assertDestinationFree(from, to, args['to'])
  await fs.rename(from, to)
  if (checkpoint) {
    await checkpoint.recordMove(from, to)
    await checkpoint.commit().catch(() => undefined)
  }
  return { ok: true, observation: `Moved ${basename(from)} to ${to}.` }
}

export async function renameFile(ctx: ContainmentContext, args: Record<string, unknown>, checkpoint?: RunCheckpoint): Promise<ToolResult> {
  const p = resolveContainedPath(argString(args, 'path'), ctx)
  assertSafePath(p)
  const newName = argString(args, 'newName')
  if (newName.includes('/') || newName.includes('\\') || newName === '.' || newName === '..') {
    throw new Error(`Path rejected (newName must be a plain file name): ${newName.slice(0, 120)}`)
  }
  const to = join(dirname(p), newName)
  // a rename must not create a sensitive name (.env, id_rsa, credentials*)
  if (isSensitiveFileName(newName)) throw new Error(`Path rejected (sensitive file): ${newName.slice(0, 120)}`)
  assertSafePath(to)
  // row 10 (§4.5 item 1): rename_file had no work-folder check at all; now
  // the file and its new name must both lie inside the work folder, and
  // neither may be the purr internal folder or lie inside it
  if (!ctx.workFolder) throw new Error('rename_file needs a work folder; none is set')
  const workRoot = resolve(ctx.workFolder)
  assertMovableSource(workRoot, p, args['path'])
  if (isInternalPath(ctx.workFolder, p)) throw new Error(`Path rejected (purr internal folder): ${String(args['path']).slice(0, 120)}`)
  if (isInternalPath(ctx.workFolder, to)) throw new Error(`Path rejected (purr internal folder): ${newName.slice(0, 120)}`)
  // row 55 (audit zone 1, F1): the row-40 symlink rule (the new name shares
  // the folder, so checking the source covers both)
  assertNoSymlinkBelowInCode(ctx, p, args['path'], 'rename_file')
  // row 79 (O3): the new name is one the model chose
  assertPortableNewName(workRoot, to)
  await fs.access(p)
  await assertDestinationFree(p, to, newName)
  await fs.rename(p, to)
  if (checkpoint) {
    await checkpoint.recordMove(p, to)
    await checkpoint.commit().catch(() => undefined)
  }
  return { ok: true, observation: `Renamed ${basename(p)} to ${newName}.` }
}

export async function writeReport(ctx: ContainmentContext, args: Record<string, unknown>, checkpoint?: RunCheckpoint): Promise<ToolResult> {
  if (!ctx.workFolder) throw new Error('write_report needs a work folder; none is set')
  const rel = argString(args, 'path')
  const content = typeof args['content'] === 'string' ? (args['content'] as string) : ''
  if (!content.trim()) throw new Error('write_report needs non-empty "content"')
  const ext = extname(rel).replace('.', '').toLowerCase()
  if (!['md', 'csv', 'txt'].includes(ext)) throw new Error(`write_report supports .md, .csv or .txt, got .${ext || '?'}`)
  const buf = Buffer.from(content, 'utf8')
  if (buf.length > MAX_REPORT_BYTES) throw new Error(`Report too large (max ${MAX_REPORT_BYTES / 1024} KB)`)
  // reports always land inside the work folder, never over an attached file
  const p = resolve(ctx.workFolder, rel)
  assertSafePath(p)
  const workRoot = resolve(ctx.workFolder)
  if (p !== workRoot && !p.startsWith(workRoot.endsWith(sep) ? workRoot : workRoot + sep)) throw new Error(`Path rejected (outside the work folder): ${rel.slice(0, 120)}`)
  // row 10 (§4.5 item 1): write_report does not go through
  // resolveContainedPath, so it applies the .purr/ refusal itself
  if (isInternalPath(ctx.workFolder, p)) throw new Error(`Path rejected (purr internal folder): ${rel.slice(0, 120)}`)
  // write_report does not go through resolveContainedPath, so the sensitive
  // name refusal is applied here too (credentials.txt, .env.txt, ...)
  if (isSensitiveFileName(basename(p))) throw new Error(`Path rejected (sensitive file): ${rel.slice(0, 120)}`)
  // row 55 (audit zone 1, F1): write_report never asks, so a report through
  // a symlinked folder would land outside the work folder silently
  assertNoSymlinkBelowInCode(ctx, p, args['path'], 'write_report')
  // row 79 (O3): the report's name (and any folder in it) the model chose
  assertPortableNewName(workRoot, p)
  // row 10 (§4.5 item 2): the snapshot is taken after every refusal check
  // above, immediately before the write; a refused call records nothing
  if (checkpoint) {
    try {
      await checkpoint.beforeWrite(p)
    } catch (e) {
      // no checkpoint, no change (§4.2): the tool does not write
      throw new Error(`could not save an undo checkpoint: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  try {
    await writeFileContent(p, content)
  } finally {
    // afterWrite runs even when the write threw: it hashes what is on disk
    // then (the write is a plain fs.writeFile, it can fail half way)
    if (checkpoint) {
      await checkpoint.afterWrite(p).catch(() => undefined)
      await checkpoint.commit().catch(() => undefined)
    }
  }
  // M4: real KPIs about what was written
  const kpis: NonNullable<ToolResult['kpis']> = [
    { key: 'bytes', label: 'Report size', value: `${(buf.length / 1024).toFixed(1)} KB`, sub: rel },
    { key: 'lines', label: 'Lines written', value: String(content.split('\n').length), sub: ext.toUpperCase() },
  ]
  return {
    ok: true,
    observation: `Wrote ${p} (${buf.length} bytes).`,
    artifact: { path: p, kind: ext === 'csv' ? 'csv' : 'md' },
    kpis,
  }
}

/* ---------------- row 40: write_file ---------------- */
/* Creates or overwrites ONE text file inside the work folder (code mode:
   any text file, binary refused). Same shape as edit_file/write_report:
   resolveContainedPath (.purr refused), work-folder only, checkpointed by
   the row 10 undo (beforeWrite/afterWrite around the write), confirmed
   destructive by the loop, 512 KB content cap, NUL byte refused. */

export async function writeFileTool(ctx: ContainmentContext, args: Record<string, unknown>, checkpoint?: RunCheckpoint): Promise<ToolResult> {
  if (!ctx.workFolder) throw new Error('write_file needs a work folder; none is set')
  const p = resolveContainedPath(argString(args, 'path'), ctx)
  assertSafePath(p)
  const workRoot = resolve(ctx.workFolder)
  if (p !== workRoot && !p.startsWith(workRoot.endsWith(sep) ? workRoot : workRoot + sep)) {
    throw new Error(`Path rejected (outside the work folder): ${String(args['path']).slice(0, 120)}`)
  }
  // row 40 (containment): a path crossing a symlink is refused
  assertNoSymlinkBelowInCode(ctx, p, args['path'], 'write_file')
  // row 79 (O3): the file's name (and any folder in it) the model chose
  assertPortableNewName(workRoot, p)
  const ext = extOf(p)
  if (isBinaryExt(p)) throw new Error(`write_file refuses binary files: .${ext || '?'}`)
  const content = typeof args['content'] === 'string' ? (args['content'] as string) : null
  if (content === null) throw new Error('Missing or invalid argument "content"')
  if (content.includes('\u0000')) throw new Error('write_file refuses binary content (NUL byte)')
  const buf = Buffer.from(content, 'utf8')
  if (buf.length > WRITE_FILE_MAX_BYTES) {
    throw new Error(`Content too large for write_file (max ${WRITE_FILE_MAX_BYTES / 1024} KB); the file is left untouched`)
  }
  // row 10 (§4.5 item 2): the snapshot is taken after every refusal check
  // above, immediately before the write; a refused call records nothing
  if (checkpoint) {
    try {
      await checkpoint.beforeWrite(p)
    } catch (e) {
      throw new Error(`could not save an undo checkpoint: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  try {
    await writeFileContent(p, content)
  } finally {
    // afterWrite runs even when the write threw: it hashes what is on disk
    // then (the write is a plain fs.writeFile, it can fail half way)
    if (checkpoint) {
      await checkpoint.afterWrite(p).catch(() => undefined)
      await checkpoint.commit().catch(() => undefined)
    }
  }
  return { ok: true, observation: `Wrote ${p} (${buf.length} bytes).` }
}
