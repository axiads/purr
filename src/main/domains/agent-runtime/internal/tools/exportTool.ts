/**
 * Row 64 part 2: the export_document tool. One real file in the asked
 * format (pdf, docx, xlsx, csv, md, txt, html, json), produced by purr
 * itself: the pure builders of documents/internal/exportDoc.ts and the
 * OOXML writers, the PDF through the hidden-window printToPDF of
 * documents/internal/exportPlace.ts (the same pattern as export:pdf).
 *
 * Placement and refusals follow write_report (the tool that also never
 * asks): the work folder is required, the path stays inside it (the
 * row-55 symlink rule included), the .purr folder is off-limits, and a
 * TAKEN name is refused - the row's "never overwriting without asking"
 * is answered here by never overwriting: the model asks the user for
 * another name (the artifact cards' Save as is the dialog path that does
 * ask, with Overwrite / Save a copy). The undo checkpoint wraps the
 * write exactly like write_report's, so the run's Files changed lists
 * the export.
 */
import { promises as fs } from 'node:fs'
import { basename, resolve, sep } from 'node:path'
import {
  EXPORT_FORMATS,
  EXPORT_SOURCES,
  parseExportContent,
  buildExportDocument,
  sanitizeFileName,
  blocksToHtmlDocument,
  renderPdfFromHtml,
  existsPath,
} from '../../../documents/index'
import { isSensitiveFileName, type ContainmentContext } from '../../../safety/index'
import { isInternalPath, isProtectedPath, protectedBelowRoot, type RunCheckpoint } from '../../../safety/index'
import { type ToolResult, argString, assertNoSymlinkBelowInCode } from './common'

/** The content cap of the tool: 4 MB of source text (the builders and the
    printToPDF window handle far less than that comfortably). */
export const EXPORT_DOCUMENT_MAX_BYTES = 4 * 1024 * 1024

export async function exportDocumentTool(
  ctx: ContainmentContext,
  args: Record<string, unknown>,
  checkpoint?: RunCheckpoint,
): Promise<ToolResult> {
  if (!ctx.workFolder) throw new Error('export_document needs a work folder; none is set')
  const formatRaw = argString(args, 'format').trim().toLowerCase()
  if (!(EXPORT_FORMATS as readonly string[]).includes(formatRaw)) {
    throw new Error(`export_document: unknown format "${formatRaw.slice(0, 40)}"; use pdf, docx, xlsx, csv, md, txt, html or json`)
  }
  const format = formatRaw as (typeof EXPORT_FORMATS)[number]
  const sourceRaw = (typeof args['source'] === 'string' && args['source'].trim() ? args['source'].trim().toLowerCase() : 'markdown')
  if (!(EXPORT_SOURCES as readonly string[]).includes(sourceRaw)) {
    throw new Error(`export_document: unknown source "${sourceRaw.slice(0, 40)}"; use markdown, html or table`)
  }
  const source = sourceRaw as (typeof EXPORT_SOURCES)[number]
  const content = typeof args['content'] === 'string' ? args['content'] : ''
  if (!content.trim()) throw new Error('export_document needs non-empty "content"')
  const buf = Buffer.from(content, 'utf8')
  if (buf.length > EXPORT_DOCUMENT_MAX_BYTES) {
    throw new Error(`Content too large for export_document (max ${EXPORT_DOCUMENT_MAX_BYTES / 1024 / 1024} MB); the file is left untouched`)
  }
  const askedName = typeof args['fileName'] === 'string' ? args['fileName'] : ''
  if (!askedName.trim()) throw new Error('export_document needs "fileName" (the file name inside the work folder)')
  const fileName = sanitizeFileName(askedName, format)
  if (fileName.includes('/') || fileName.includes('\\')) throw new Error(`Path rejected (fileName must be a plain file name): ${askedName.slice(0, 120)}`)
  const p = resolve(ctx.workFolder, fileName)
  const workRoot = resolve(ctx.workFolder)
  if (p === workRoot || !p.startsWith(workRoot.endsWith(sep) ? workRoot : workRoot + sep)) throw new Error(`Path rejected (outside the work folder): ${fileName.slice(0, 120)}`)
  if (isInternalPath(ctx.workFolder, p)) throw new Error(`Path rejected (purr internal folder): ${fileName.slice(0, 120)}`)
  // like write_report, export_document does not go through
  // resolveContainedPath, so the sensitive name refusal is applied here too
  if (isSensitiveFileName(basename(p))) throw new Error(`Path rejected (sensitive file): ${fileName.slice(0, 120)}`)
  // row 62 part 2 (merged with row 64): the protected folders of the run
  // (~/.ssh, browser profiles, purr's userData, the user's list) are refused
  // in every mode, Bypass included - the same rule resolveContainedPath
  // applies to every other file tool; home-rooted sessions included
  const prot = protectedBelowRoot(ctx.workFolder, ctx.protectedPaths ?? [])
  if (prot.length > 0 && isProtectedPath(p, prot)) throw new Error(`Path rejected (protected folder): ${fileName.slice(0, 120)}`)
  // row 55 (audit zone 1, F1): the same symlink rule write_report applies
  assertNoSymlinkBelowInCode(ctx, p, fileName, 'export_document')
  // the row's "never overwriting without asking": the tool never overwrites
  if (await existsPath(p)) {
    throw new Error(`${fileName} already exists; export_document never overwrites - ask the user for another file name`)
  }
  const doc = parseExportContent(source, content, askedName.trim())
  const bytes =
    format === 'pdf'
      ? await renderPdfFromHtml(blocksToHtmlDocument(doc, true))
      : buildExportDocument(doc, format)
  // row 10 (§4.5 item 2): the snapshot after every refusal check, right
  // before the write; a refused call records nothing (write_report's order)
  if (checkpoint) {
    try {
      await checkpoint.beforeWrite(p)
    } catch (e) {
      throw new Error(`could not save an undo checkpoint: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  // row 85 (S1): exclusive create; the PDF render and the checkpoint above
  // leave a window in which another run or the user may create the file.
  // That file is not this run's: its checkpoint entry keeps no hash, so an
  // undo never removes it
  let foreign = false
  try {
    try {
      await fs.writeFile(p, bytes, { flag: 'wx' })
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') {
        foreign = true
        throw new Error(`${fileName} already exists; export_document never overwrites - ask the user for another file name`)
      }
      throw e
    }
  } finally {
    if (checkpoint) {
      if (!foreign) await checkpoint.afterWrite(p).catch(() => undefined)
      await checkpoint.commit().catch(() => undefined)
    }
  }
  const size = bytes.length
  return {
    ok: true,
    observation: `Exported ${p} (${format}, ${size} bytes). The file is in the work folder; never overwrite it without asking.`,
  }
}