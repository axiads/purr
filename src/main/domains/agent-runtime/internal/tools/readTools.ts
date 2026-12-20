import { readRunHistory } from '../continuityStore'
/* Refactor C2: the read-side tools (list_files, read_document, read_file, search_code, search_in_documents, extract_table), moved verbatim from tools.ts. */
import { promises as fs } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { ALLOWED_EXTENSIONS, assertSafePath, extOf, listFolder, parseDocumentFile } from '../../../documents/index'
import { isSensitiveFileName, resolveContainedPath, type ContainmentContext } from '../../../safety/index'
import { formatNumberedRead, formatNotListedLine, formatTreeLines, isBinaryBuffer, isBinaryExt, matchesGlob, RegexFileSearcher, walkTree, LIST_DEPTH_DEFAULT, LIST_DEPTH_MAX, SEARCH_FILE_MAX_BYTES, SEARCH_MAX_HITS, SEARCH_WALK_MAX_ENTRIES } from '../../../documents/index'
import { buildDocDigest } from '../../../documents/index'
import { MAX_READ_CHARS, MAX_SEARCH_HITS, READ_FILE_MAX_BYTES, TEXT_FILE_EXT, type ToolResult, argString, assertNoSymlinkBelowInCode, protectedSkip, truncate } from './common'

/** Row 40: list_files lists folders (`rel/` lines) and recurses to depth in
    EVERY mode; outside code mode the existing extension filter for files
    stays, in code mode every non-binary file is listed. depth is a tool-only
    parameter (default 2, max 6, clamped - a bad depth never fails the call).
    The walk itself (skip list, symlinks as `rel@`, 400-entry cap with
    `[... N more]`) lives in codeTools.ts. */
export async function listFiles(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const dirArg = typeof args['dir'] === 'string' ? (args['dir'] as string).trim() : ''
  const dir = dirArg ? resolveContainedPath(dirArg, ctx) : ctx.workFolder
  if (!dir) throw new Error('list_files needs a work folder; none is set for this session')
  assertSafePath(dir)
  // review row 40: resolveContainedPath is lexical, so a `dir` through a
  // symlinked folder would list what lies outside; refused in code mode
  // like the other path-taking tools
  if (dirArg) assertNoSymlinkBelowInCode(ctx, dir, args['dir'], 'list_files')
  let depth = LIST_DEPTH_DEFAULT
  const depthRaw = args['depth']
  if (depthRaw !== undefined && depthRaw !== null) {
    if (typeof depthRaw !== 'number' || !Number.isFinite(depthRaw)) throw new Error('list_files: depth must be a number')
    depth = Math.max(1, Math.min(LIST_DEPTH_MAX, Math.floor(depthRaw)))
  }
  const codeMode = ctx.mode === 'code'
  const walk = await walkTree(dir, {
    depth,
    fileFilter: codeMode ? 'code' : 'extensions',
    allowedExtensions: codeMode ? undefined : ALLOWED_EXTENSIONS,
    sniffFiles: codeMode,
    skipPath: protectedSkip(ctx),
    // review row 48 (F1): every run lists in code mode now, so the document
    // and image types (pdf, docx, xlsx, png, jpg) stay visible to the model
    ...(codeMode ? { alsoKeep: ALLOWED_EXTENSIONS } : {}),
  })
  if (walk.entries.length === 0) {
    // row 42 part 1: a folder whose only files the mode's filter dropped is
    // never called empty; it names what it holds and points at Code mode
    if (walk.filtered > 0) {
      return {
        ok: true,
        observation: `Folder ${dir} holds ${walk.filtered} files, none listed in this mode.\n` +
          formatNotListedLine(walk.filtered, walk.filteredExts),
      }
    }
    return { ok: true, observation: `Folder ${dir} is empty (no files found).` }
  }
  const lines = formatTreeLines(walk.entries, walk.more)
  // row 42 part 1: the files this mode's filter dropped are counted once,
  // with their extensions, on one line at the end of the listing
  if (walk.filtered > 0) lines.push(formatNotListedLine(walk.filtered, walk.filteredExts))
  return { ok: true, observation: `Tree of ${dir} (depth ${depth}, ${walk.entries.length} entries):\n` + lines.join('\n') }
}

export async function readDocument(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const p = resolveContainedPath(argString(args, 'path'), ctx)
  assertSafePath(p)
  // row 55 (audit zone 1, F1): the row-40 symlink rule of read_file applies
  // here too; parseDocumentFile follows symlinks out of the work folder
  assertNoSymlinkBelowInCode(ctx, p, args['path'], 'read_document')
  const doc = await parseDocumentFile(p)
  if (doc.scanned) {
    return { ok: true, observation: `${basename(p)} is a scanned PDF without a text layer; OCR is out of scope.` }
  }
  const text = doc.text?.trim() ?? ''
  if (!text) {
    // row 52: an empty file says so in those words (a small model re-read
    // "no extractable text" with read_file to find out what it meant)
    const size = await fs.stat(p).then((st) => st.size).catch(() => -1)
    if (size === 0 || (doc.text ?? '').length > 0) return { ok: true, observation: `${basename(p)} is empty: it has no text at all${size === 0 ? ' (0 bytes)' : ' (only blank lines)'}.` }
    return { ok: true, observation: `${basename(p)} has no extractable text.` }
  }
  const meta = [doc.pages ? `${doc.pages} pages` : '', doc.sheets ? `${doc.sheets} sheets` : ''].filter(Boolean).join(', ')
  // row 40 (doc follow-ups): the digest of this read travels with the result;
  // the loop collects it (max 3) and returns it on the run's done event
  const digest = buildDocDigest(doc.text ?? '')
  return {
    ok: true,
    observation: `Content of ${basename(p)}${meta ? ` (${meta})` : ''}:\n${truncate(text, MAX_READ_CHARS)}`,
    ...(digest ? { docRead: { path: p, digest } } : {}),
  }
}

/* ---------------- row 40: read_file ---------------- */
/* Any text file of the work folder (code mode): binary refused (known binary
   extension or a NUL byte in the first 8 KB), numbered lines, startLine /
   endLine range, 6000-char output cap with a continuation hint. In code mode
   a path crossing a symlink is refused (assertNoSymlinkBelowInCode). */

export async function readFileTool(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  if (typeof args['path'] === 'string' && args['path'].startsWith('purr-history:')) {
    if (!ctx.sessionId) throw new Error('A session is required for run history')
    const text = await readRunHistory(ctx.sessionId, args['path'])
    if (typeof args['charOffset'] === 'number' && Number.isFinite(args['charOffset'])) return { ok: true, observation: text.slice(Math.max(0, Math.floor(args['charOffset'])), Math.max(0, Math.floor(args['charOffset'])) + MAX_READ_CHARS) }
    const offset = typeof args['offset'] === 'number' ? Math.max(1, Math.floor(args['offset'])) : 1
    const limit = typeof args['limit'] === 'number' ? Math.max(1, Math.min(200, Math.floor(args['limit']))) : 100
    return { ok: true, observation: text.split('\n').slice(offset - 1, offset - 1 + limit).map((line, index) => `${offset + index}: ${line}`).join('\n').slice(0, MAX_READ_CHARS) }
  }
  const p = resolveContainedPath(argString(args, 'path'), ctx)
  assertSafePath(p)
  assertNoSymlinkBelowInCode(ctx, p, args['path'], 'read_file')
  const st = await fs.stat(p)
  if (!st.isFile()) throw new Error(`Not a file: ${basename(p)}`)
  if (st.size > READ_FILE_MAX_BYTES) throw new Error(`File too large for read_file (max ${READ_FILE_MAX_BYTES / (1024 * 1024)} MB)`)
  const buf = await fs.readFile(p)
  if (isBinaryExt(p) || isBinaryBuffer(buf)) throw new Error(`read_file refuses binary files: ${basename(p)}`)
  let text: string
  try {
    // strict like edit_file: a lossy read would show U+FFFD garbage to the model
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch (e) {
    if (e instanceof TypeError) throw new Error(`read_file only reads UTF-8 text; ${basename(p)} is not valid UTF-8`)
    throw e
  }
  // row 78: CRLF files (Windows) show no stray \r at each line end; edit_file
  // takes the LF text back (adaptLineEndings)
  const lines = text.split(/\r?\n/)
  const startRaw = args['startLine']
  const endRaw = args['endLine']
  let start = 1
  let end = lines.length
  if (startRaw !== undefined && startRaw !== null) {
    if (typeof startRaw !== 'number' || !Number.isInteger(startRaw)) throw new Error('read_file: startLine must be an integer')
    start = startRaw
  }
  if (endRaw !== undefined && endRaw !== null) {
    if (typeof endRaw !== 'number' || !Number.isInteger(endRaw)) throw new Error('read_file: endLine must be an integer')
    end = endRaw
  }
  const read = formatNumberedRead(lines, start, end)
  let body = read.text
  if (read.shownUpTo < Math.min(end, lines.length)) {
    const rest = Math.min(end, lines.length) - read.shownUpTo
    body += `\n[... lines ${read.shownUpTo + 1}-${read.shownUpTo + rest} not shown (${rest} more lines); use startLine/endLine]`
  }
  return { ok: true, observation: `Content of ${basename(p)} (${lines.length} lines):\n${body}` }
}

/* ---------------- row 40: search_code ---------------- */
/* Case-insensitive substring by default on the main thread; the regex only
   runs with regex:true, inside a fresh worker per file with a 200 ms budget
   (codeTools.RegexFileSearcher, one worker for the whole search): an over-budget file is reported as
   `[regex too slow in <path>, skipped]` and the search goes on with a fresh
   worker. Same skip list as list_files, max 2 MB per file, max 80 hits as
   `path:line: text`. */

export async function searchCode(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const query = argString(args, 'query')
  const asRegex = args['regex'] === true
  const globArg = typeof args['glob'] === 'string' ? (args['glob'] as string).trim() : ''
  const scopeArg = typeof args['path'] === 'string' ? (args['path'] as string).trim() : ''
  let root: string | null = null
  const single: string[] = []
  if (scopeArg) {
    const p = resolveContainedPath(scopeArg, ctx)
    assertSafePath(p)
    assertNoSymlinkBelowInCode(ctx, p, args['path'], 'search_code')
    const st = await fs.stat(p)
    if (st.isFile()) single.push(p)
    else root = p
  } else {
    if (!ctx.workFolder) throw new Error('search_code needs a work folder or a path; none is set')
    root = resolve(ctx.workFolder)
  }
  const files: { abs: string; rel: string }[] = []
  for (const p of single) {
    if (globArg && !matchesGlob(basename(p), basename(p), globArg)) continue
    files.push({ abs: p, rel: basename(p) })
  }
  let walkCut = 0
  if (root) {
    // review row 40: the search walk has its own, larger cap (the list_files
    // 400-entry cap silently hid every file past it from the search)
    const walk = await walkTree(root, { fileFilter: 'code', sniffFiles: false, includeSizes: false, maxEntries: SEARCH_WALK_MAX_ENTRIES, skipPath: protectedSkip(ctx) })
    walkCut = walk.more
    for (const e of walk.entries) {
      if (e.kind !== 'file') continue
      // sensitive names are never searched, walked or single-file scope
      // except when the scope itself was an explicitly attached file
      if (isSensitiveFileName(basename(e.rel))) continue
      if (globArg && !matchesGlob(basename(e.rel), e.rel, globArg)) continue
      files.push({ abs: join(root, e.rel), rel: e.rel })
    }
  }
  const hits: string[] = []
  const slow: string[] = []
  let scanned = 0
  // review row 40: one worker serves the whole search (a fresh one only
  // after a slow file was cut); closed on every path out of the loop
  const regexSearcher = asRegex ? new RegexFileSearcher(query) : null
  try {
    for (const f of files) {
      if (hits.length >= SEARCH_MAX_HITS) break
      scanned++
      if (regexSearcher) {
        const res = await regexSearcher.search(f.abs)
        if (res.kind === 'slow') {
          slow.push(`[regex too slow in ${f.rel}, skipped]`)
          continue
        }
        if (res.kind === 'error') throw new Error(`search_code: ${res.message}`)
        if (res.kind === 'skip') continue
        for (const h of res.hits ?? []) {
          if (hits.length >= SEARCH_MAX_HITS) break
          hits.push(`${f.rel}:${h.line}: ${truncate(h.text, 200)}`)
        }
      } else {
        // substring: main thread, the file read whole (2 MB cap) and NUL-sniffed
        let buf: Buffer
        try {
          const st = await fs.stat(f.abs)
          if (!st.isFile() || st.size > SEARCH_FILE_MAX_BYTES) continue
          buf = await fs.readFile(f.abs)
        } catch {
          continue // unreadable file: skip, the observation still reports the hits
        }
        if (isBinaryBuffer(buf)) continue
        const lines = new TextDecoder('utf-8').decode(buf).split('\n')
        const q = query.toLowerCase()
        lines.forEach((line, i) => {
          if (hits.length < SEARCH_MAX_HITS && line.toLowerCase().includes(q)) {
            hits.push(`${f.rel}:${i + 1}: ${truncate(line.trim(), 200)}`)
          }
        })
      }
    }
  } finally {
    regexSearcher?.close()
  }
  const cutNote = walkCut > 0
    ? `[search covered the first ${SEARCH_WALK_MAX_ENTRIES} entries of the tree, ${walkCut} more not searched; narrow it with path or glob]`
    : ''
  if (hits.length === 0 && slow.length === 0) {
    return { ok: true, observation: `No matches for "${query}" in ${scanned} file(s).${cutNote ? '\n' + cutNote : ''}` }
  }
  const out: string[] = []
  if (hits.length > 0) out.push(`${hits.length} match(es) for "${query}":`)
  out.push(...hits, ...slow)
  if (hits.length >= SEARCH_MAX_HITS) out.push(`[... cut at ${SEARCH_MAX_HITS} hits]`)
  if (cutNote && hits.length < SEARCH_MAX_HITS) out.push(cutNote)
  return { ok: true, observation: out.join('\n') }
}

export async function searchInDocuments(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const query = argString(args, 'query')
  const queryLc = query.toLowerCase()
  const scopeArg = typeof args['path'] === 'string' ? (args['path'] as string).trim() : ''
  let files: { path: string; name: string }[]
  // a single explicit scope already went through resolveContainedPath, whose
  // attached-file exception is the user's intent; walked/listed files are not
  let singleScope = false
  if (scopeArg) {
    const p = resolveContainedPath(scopeArg, ctx)
    assertSafePath(p)
    // row 55 (audit zone 1, F1): a scope through a symlinked folder would
    // list and search what lies outside the work folder
    assertNoSymlinkBelowInCode(ctx, p, args['path'], 'search_in_documents')
    const st = await fs.stat(p)
    singleScope = !st.isDirectory()
    files = st.isDirectory() ? (await listFolder(p)).map((f) => ({ path: f.path, name: f.name })) : [{ path: p, name: basename(p) }]
  } else {
    if (!ctx.workFolder) throw new Error('search_in_documents needs a work folder or a path; none is set')
    files = (await listFolder(ctx.workFolder)).map((f) => ({ path: f.path, name: f.name }))
  }
  const hits: string[] = []
  let scanned = 0
  // row 62 review: a protected file directly in the folder is never read
  const skip = protectedSkip(ctx)
  for (const f of files) {
    if (hits.length >= MAX_SEARCH_HITS) break
    if (skip && skip(f.path)) continue
    if (!singleScope && isSensitiveFileName(f.name)) continue
    if (!TEXT_FILE_EXT.has(extOf(f.name))) continue
    scanned++
    try {
      const doc = await parseDocumentFile(f.path)
      const lines = (doc.text ?? '').split('\n')
      lines.forEach((line, i) => {
        if (hits.length < MAX_SEARCH_HITS && line.toLowerCase().includes(queryLc)) {
          hits.push(`${f.name}:${i + 1}: ${truncate(line.trim(), 200)}`)
        }
      })
    } catch {
      // unreadable file: skip, the observation still reports the hits found
    }
  }
  if (hits.length === 0) {
    return { ok: true, observation: `No matches for "${query}" in ${scanned} text file(s).` }
  }
  return { ok: true, observation: `${hits.length} match(es) for "${query}":\n` + hits.join('\n') }
}

export async function extractTable(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const p = resolveContainedPath(argString(args, 'path'), ctx)
  assertSafePath(p)
  // row 55 (audit zone 1, F1): the row-40 symlink rule
  assertNoSymlinkBelowInCode(ctx, p, args['path'], 'extract_table')
  const doc = await parseDocumentFile(p)
  const rows = doc.rows
  if (!rows || rows.length === 0) {
    return { ok: true, observation: `${basename(p)} has no tabular data (rows).` }
  }
  const columns = rows[0] ?? []
  const body = rows.slice(1)
  // row 40 (doc follow-ups): the digest of this read travels with the result
  const digest = buildDocDigest(doc.text ?? '')
  // M4: real KPIs - row count plus the total of every fully numeric column
  const kpis: NonNullable<ToolResult['kpis']> = [
    { key: 'rows', label: 'Data rows', value: String(body.length), sub: basename(p) },
  ]
  columns.forEach((col, i) => {
    const cells = body.map((r) => (r[i] ?? '').trim())
    if (cells.length > 0 && cells.every((c) => c !== '' && Number.isFinite(Number(c)))) {
      const total = cells.reduce((a, c) => a + Number(c), 0)
      kpis.push({ key: `sum:${col}`, label: `Total ${col}`, value: String(Math.round(total * 100) / 100), sub: `${cells.length} rows` })
    }
  })
  // row 52: the observation carries the rows themselves (a small model
  // answered "no data" from the column list alone) and, for a workbook with
  // several sheets, which sheet this is and where the others are
  const names = doc.sheetNames ?? []
  const sheetNote = names.length > 1
    ? ` (sheet "${names[0]}", the first of ${names.length}: ${names.map((n) => `"${n}"`).join(', ')}; read_document shows every sheet)`
    : names.length === 1 ? ` (sheet "${names[0]}")` : ''
  const rowsText = truncate(rows.map((r) => r.join(' | ')).join('\n'), MAX_READ_CHARS)
  return {
    ok: true,
    observation: `Table ${basename(p)}${sheetNote}: ${body.length} data row(s), columns: ${columns.join(' | ')}.\n${rowsText}`,
    table: { title: basename(p), columns, rows: body },
    kpis,
    ...(digest ? { docRead: { path: p, digest } } : {}),
  }
}
