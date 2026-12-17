/**
 * Row 64 part 2: the export content model and the format builders. Pure
 * module (node builtins only): the unit gate imports it directly and the
 * agent tool + the export:document IPC share it.
 *
 * content arrives as markdown, html or table text (the tool's `source`);
 * it becomes one document model (headings, paragraphs, lists, tables),
 * and each format renders that model: csv (RFC 4180, CRLF; the BOM is
 * added where the file is written), md, txt, html, json, docx and xlsx
 * through ooxml.ts. pdf renders the html model in a hidden window (the
 * caller does that part - it needs Electron).
 */
import { INLINE_MD_RE, buildDocx, buildXlsx, stripInlineMarkdown, type DocxBlock } from './ooxml'
import { portableFileName } from '../../../../shared/fileNames'

export const EXPORT_FORMATS = ['pdf', 'docx', 'xlsx', 'csv', 'md', 'txt', 'html', 'json'] as const
export type ExportFormat = (typeof EXPORT_FORMATS)[number]

export const EXPORT_SOURCES = ['markdown', 'html', 'table'] as const
export type ExportSource = (typeof EXPORT_SOURCES)[number]

export const EXPORT_EXTENSION: Record<ExportFormat, string> = {
  pdf: 'pdf',
  docx: 'docx',
  xlsx: 'xlsx',
  csv: 'csv',
  md: 'md',
  txt: 'txt',
  html: 'html',
  json: 'json',
}

/* ---------------- the document model ---------------- */

export type DocBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'table'; header: string[] | null; rows: string[][] }

export interface ExportDoc {
  title: string | null
  blocks: DocBlock[]
}

/* ---------------- markdown source ---------------- */

/** The model keeps the inline markdown of a markdown source (docx turns it
    into bold/italic runs, md writes it back as is); every other format
    reads the plain text through plainDoc. */
const keepInline = (s: string): string => s

/** The same model with the inline markers removed (csv, txt, html, json,
    xlsx and the pdf's html). */
export function plainDoc(doc: ExportDoc): ExportDoc {
  const p = stripInlineMarkdown
  return {
    title: doc.title,
    blocks: doc.blocks.map((b): DocBlock => {
      if (b.kind === 'heading') return { ...b, text: p(b.text) }
      if (b.kind === 'paragraph') return { ...b, text: p(b.text) }
      if (b.kind === 'list') return { ...b, items: b.items.map(p) }
      return { ...b, header: b.header ? b.header.map(p) : null, rows: b.rows.map((r) => r.map(p)) }
    }),
  }
}

/** The minimal markdown reader of the row: headings, bullets, ordered
    lists, pipe tables, paragraphs. Everything else is a paragraph line;
    nested structures are not part of the minimal writer. */
export function parseMarkdownBlocks(src: string): DocBlock[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  const blocks: DocBlock[] = []
  let i = 0
  const isTableLine = (l: string) => /^\s*\|.*\|\s*$/.test(l)
  const isSepLine = (l: string) => /^\s*\|?[\s:|-]+\|?\s*$/.test(l) && l.includes('-')
  const splitRow = (l: string) =>
    l.trim().replace(/^\||\|$/g, '').split('|').map((c) => keepInline(c.trim()))
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      blocks.push({ kind: 'heading', level: h[1].length, text: keepInline(h[2].trim()) })
      i++
      continue
    }
    if (isTableLine(line) && i + 1 < lines.length && isSepLine(lines[i + 1])) {
      const header = splitRow(line)
      const rows: string[][] = []
      i += 2
      while (i < lines.length && isTableLine(lines[i])) {
        rows.push(splitRow(lines[i]))
        i++
      }
      blocks.push({ kind: 'table', header, rows })
      continue
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line)
    if (bullet) {
      const items: string[] = []
      while (i < lines.length) {
        const b = /^\s*[-*+]\s+(.*)$/.exec(lines[i])
        if (!b) break
        items.push(keepInline(b[1].trim()))
        i++
      }
      blocks.push({ kind: 'list', ordered: false, items })
      continue
    }
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (ordered) {
      const items: string[] = []
      while (i < lines.length) {
        const b = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i])
        if (!b) break
        items.push(keepInline(b[1].trim()))
        i++
      }
      blocks.push({ kind: 'list', ordered: true, items })
      continue
    }
    blocks.push({ kind: 'paragraph', text: keepInline(line.trim()) })
    i++
  }
  return blocks
}

/* ---------------- html source ---------------- */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** Row 85 (F15): fromCodePoint throws above U+10FFFF; such a reference stays as written. */
const fromCodePointSafe = (m: string, cp: number): string => (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m)

export function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (m, d) => fromCodePointSafe(m, Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => fromCodePointSafe(m, parseInt(h, 16)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => ENTITIES[name.toLowerCase()] ?? m)
}

const stripTags = (s: string): string => decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()

/** The minimal html reader of the row: headings, paragraphs, lists,
    tables and pre. Not a browser-grade parser - the export only needs
    the text and the table cells of a document the user (or the model)
    already has. Blocks come out in document order. */
export function parseHtmlBlocks(src: string): DocBlock[] {
  const src2 = src.replace(/\r\n?/g, '\n')
  /** 1 = the character belongs to a structured element (table, heading,
      list item, paragraph, pre): the bare-text pass skips it. */
  const mask = new Uint8Array(src2.length)
  const mark = (at: number, len: number) => {
    for (let i = at; i < Math.min(at + len, src2.length); i++) mask[i] = 1
  }
  const entries: { at: number; block: DocBlock }[] = []
  // tables: every <tr> becomes one row, <td>/<th> the cells
  const tableRe = /<table[^>]*>[\s\S]*?<\/table>/gi
  let tm: RegExpExecArray | null
  while ((tm = tableRe.exec(src2)) !== null) {
    const rows: string[][] = []
    const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi
    let rm: RegExpExecArray | null
    while ((rm = trRe.exec(tm[0])) !== null) {
      const cells: string[] = []
      const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi
      let cm: RegExpExecArray | null
      while ((cm = cellRe.exec(rm[1])) !== null) cells.push(stripTags(cm[1]))
      if (cells.length) rows.push(cells)
    }
    if (rows.length) {
      const width = Math.max(...rows.map((r) => r.length))
      const norm = rows.map((r) => [...r, ...Array(Math.max(0, width - r.length)).fill('')])
      entries.push({ at: tm.index, block: { kind: 'table', header: norm[0] ?? null, rows: norm.slice(1) } })
    }
    mark(tm.index, tm[0].length)
  }
  // the structured groups outside the tables; a group whose start is
  // masked (inside a table or an earlier group) is skipped
  const groups: { re: RegExp; block: (m: RegExpExecArray) => DocBlock }[] = [
    { re: /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, block: (m) => ({ kind: 'heading', level: Number(m[1]), text: stripTags(m[2]) }) },
    { re: /<pre[^>]*>([\s\S]*?)<\/pre>/gi, block: (m) => ({ kind: 'paragraph', text: decodeEntities(m[1].replace(/<[^>]*>/g, '')).trim() }) },
    {
      re: /<li[^>]*>([\s\S]*?)<\/li>/gi,
      block: (m) => {
        const before = src2.slice(0, m.index)
        const ordered = before.lastIndexOf('<ol') > before.lastIndexOf('<ul')
        return { kind: 'list', ordered, items: [stripTags(m[1])] }
      },
    },
    { re: /<p[^>]*>([\s\S]*?)<\/p>/gi, block: (m) => ({ kind: 'paragraph', text: stripTags(m[1]) }) },
  ]
  for (const g of groups) {
    g.re.lastIndex = 0
    let gm: RegExpExecArray | null
    while ((gm = g.re.exec(src2)) !== null) {
      if (mask[gm.index]) continue
      mark(gm.index, gm[0].length)
      entries.push({ at: gm.index, block: g.block(gm) })
    }
  }
  // the bare text left outside every structured element: paragraph
  // chunks (split on blank lines), each at the start of its stretch
  let stretchStart = -1
  const flushStretch = (end: number) => {
    if (stretchStart < 0) return
    const raw = src2.slice(stretchStart, end)
    for (const chunk of decodeEntities(raw.replace(/<[^>]*>/g, ' ')).split(/\n\s*\n/)) {
      const text = chunk.replace(/\s+/g, ' ').trim()
      if (text) entries.push({ at: stretchStart, block: { kind: 'paragraph', text } })
    }
    stretchStart = -1
  }
  for (let i = 0; i < src2.length; i++) {
    if (mask[i]) flushStretch(i)
    else if (stretchStart < 0) stretchStart = i
  }
  flushStretch(src2.length)
  entries.sort((a, b) => a.at - b.at)
  return entries.map((e) => e.block)
}

/* ---------------- table source ---------------- */

/** RFC 4180 CSV reading: quoted fields, doubled quotes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let i = 0
  const s = text.replace(/\r\n?/g, '\n')
  while (i < s.length) {
    const c = s[i]
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        quoted = false
        i++
        continue
      }
      field += c
      i++
      continue
    }
    if (c === '"' && field === '') {
      quoted = true
      i++
      continue
    }
    if (c === ',') {
      row.push(field)
      field = ''
      i++
      continue
    }
    if (c === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      i++
      continue
    }
    field += c
    i++
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** The table source: a JSON array of arrays (or of scalars, one column)
    first; anything else is read as CSV. */
export function parseTableContent(src: string): { header: string[] | null; rows: string[][] } {
  const trimmed = src.trim()
  if (trimmed.startsWith('[')) {
    try {
      const data: unknown = JSON.parse(trimmed)
      if (Array.isArray(data)) {
        const rows = data.map((r) =>
          Array.isArray(r) ? r.map((c) => (c === null || c === undefined ? '' : String(c))) : [r === null || r === undefined ? '' : String(r)],
        )
        return { header: null, rows }
      }
    } catch {
      /* not JSON: fall through to the CSV reading */
    }
  }
  const rows = parseCsv(trimmed)
  return { header: null, rows }
}

/* ---------------- the model from a source ---------------- */

/** title: the document's name (the html <title>, the json field); it is
    never added to the body - the content carries its own headings, and
    the caller passes the file name, which is no heading. A trailing
    format extension is dropped. */
export function parseExportContent(source: ExportSource, content: string, title?: string | null): ExportDoc {
  let blocks: DocBlock[]
  if (source === 'html') blocks = parseHtmlBlocks(content)
  else if (source === 'table') {
    const t = parseTableContent(content)
    blocks = [{ kind: 'table', header: t.header, rows: t.rows }]
  } else blocks = parseMarkdownBlocks(content)
  const name = (title ?? '').trim().replace(/\.(pdf|docx|xlsx|csv|md|txt|html|json)$/i, '').trim()
  return { title: name || null, blocks }
}

/* ---------------- format builders ---------------- */

/** RFC 4180 quoting: a field with a comma, a quote, CR or LF is quoted;
    quotes inside double. CRLF line endings (the RFC's own). The csv bytes
    below carry the UTF-8 BOM the row asks for (Excel reads the file as
    UTF-8 because of it); the other formats never do. */
export function blocksToCsv(doc: ExportDoc): string {
  const quote = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
  const lines: string[] = []
  for (const b of doc.blocks) {
    if (b.kind === 'table') {
      if (b.header) lines.push(b.header.map(quote).join(','))
      for (const r of b.rows) lines.push(r.map(quote).join(','))
    } else if (b.kind === 'list') {
      for (const it of b.items) lines.push(quote(it))
    } else {
      const text = b.kind === 'heading' ? b.text : (b.text ?? '')
      if (text) lines.push(quote(text))
    }
  }
  return lines.join('\r\n') + (lines.length ? '\r\n' : '')
}

export function blocksToText(doc: ExportDoc): string {
  const out: string[] = []
  for (const b of doc.blocks) {
    if (b.kind === 'heading') out.push(b.text, '')
    else if (b.kind === 'paragraph') out.push(b.text ?? '', '')
    else if (b.kind === 'list') {
      b.items.forEach((it, i) => out.push(`${b.ordered ? `${i + 1}.` : '-'} ${it}`))
      out.push('')
    } else {
      if (b.header) out.push(b.header.join(' | '))
      for (const r of b.rows) out.push(r.join(' | '))
      out.push('')
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

export function blocksToMarkdown(doc: ExportDoc): string {
  const out: string[] = []
  for (const b of doc.blocks) {
    if (b.kind === 'heading') out.push(`${'#'.repeat(Math.min(Math.max(b.level, 1), 6))} ${b.text}`, '')
    else if (b.kind === 'paragraph') out.push(b.text ?? '', '')
    else if (b.kind === 'list') {
      b.items.forEach((it, i) => out.push(`${b.ordered ? `${i + 1}.` : '-'} ${it}`))
      out.push('')
    } else {
      // row 85 (F30): a literal pipe in a cell would add a column
      const cell = (c: string): string => String(c).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
      if (b.header) out.push(`| ${b.header.map(cell).join(' | ')} |`, `| ${b.header.map(() => '---').join(' | ')} |`)
      for (const r of b.rows) out.push(`| ${r.map(cell).join(' | ')} |`)
      out.push('')
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

const escHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** One text of the model as html: escaped, with the inline markdown as
    strong / em / code (the markers never reach the page as text). */
function inlineHtml(text: string): string {
  const re = new RegExp(INLINE_MD_RE.source, 'g')
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    out += escHtml(text.slice(last, m.index))
    const bold = m[1] ?? m[2]
    const italic = m[3] ?? m[4]
    if (bold !== undefined) out += `<strong>${escHtml(bold)}</strong>`
    else if (italic !== undefined) out += `<em>${escHtml(italic)}</em>`
    else out += `<code>${escHtml(m[5] ?? '')}</code>`
    last = m.index + m[0].length
  }
  return out + escHtml(text.slice(last))
}

/** The html document: the same model, the same classes-free minimal
    markup. This is also what the pdf renderer loads (printToPDF). */
export function blocksToHtmlDocument(doc: ExportDoc, forPrint = false): string {
  const body: string[] = []
  for (const b of doc.blocks) {
    if (b.kind === 'heading') {
      const lvl = Math.min(Math.max(b.level, 1), 6)
      body.push(`<h${lvl}>${inlineHtml(b.text)}</h${lvl}>`)
    } else if (b.kind === 'paragraph') body.push(`<p>${inlineHtml(b.text ?? '')}</p>`)
    else if (b.kind === 'list') {
      const tag = b.ordered ? 'ol' : 'ul'
      body.push(`<${tag}>${b.items.map((it) => `<li>${inlineHtml(it)}</li>`).join('')}</${tag}>`)
    } else {
      const head = b.header ? `<tr>${b.header.map((h) => `<th>${inlineHtml(h)}</th>`).join('')}</tr>` : ''
      body.push(`<table>${head}${b.rows.map((r) => `<tr>${r.map((c) => `<td>${inlineHtml(c)}</td>`).join('')}</tr>`).join('')}</table>`)
    }
  }
  const style = forPrint
    ? '<style>body{font-family:system-ui,sans-serif;margin:2cm;}table{border-collapse:collapse;}th,td{border:1px solid #999;padding:4px 8px;}</style>'
    : ''
  return `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${escHtml(doc.title ?? 'Export')}</title>${style}</head><body>\n${body.join('\n')}\n</body></html>\n`
}

export function blocksToJson(doc: ExportDoc): string {
  return JSON.stringify({ title: doc.title, blocks: doc.blocks }, null, 2) + '\n'
}

/** xlsx sheets from the model: every table is a sheet ('Table 1', ...);
    with no table, the text lines land in one column of 'Sheet1' (the row:
    "xlsx with sheets from tables, numbers as numbers"). A JSON table
    source keeps its numbers: parseTableContent already stringified them,
    so re-read them here when they are numeric. */
function sheetsFromDoc(doc: ExportDoc): { name: string; rows: unknown[][] }[] {
  const tables = doc.blocks.filter((b): b is Extract<DocBlock, { kind: 'table' }> => b.kind === 'table')
  // plain decimal numbers only: '0x1F', '1e3', ' 7' and a leading-zero
  // code like '007' or a phone number stay text (Excel would lose them)
  const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
  const asCell = (v: string): unknown => {
    const n = Number(v)
    return DECIMAL.test(v) && Number.isFinite(n) ? n : v
  }
  if (tables.length === 0) {
    const rows = blocksToText(doc)
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => [l])
    return [{ name: 'Sheet1', rows }]
  }
  return tables.map((t, i) => {
    const rows: unknown[][] = []
    if (t.header) rows.push(t.header)
    for (const r of t.rows) rows.push(r.map(asCell))
    return { name: tables.length > 1 ? `Table ${i + 1}` : 'Sheet1', rows }
  })
}

/** Builds the bytes of every format except pdf (the caller renders the
    html model for that one). docx blocks mirror the model; the docx
    writer keeps bold/italic from the markdown inline markers. */
export function buildExportDocument(rich: ExportDoc, format: Exclude<ExportFormat, 'pdf'>): Uint8Array {
  const enc = new TextEncoder()
  const doc = format === 'md' || format === 'docx' || format === 'html' ? rich : plainDoc(rich)
  switch (format) {
    case 'csv': {
      // the UTF-8 BOM for Excel (row 64 part 2), then the RFC 4180 text
      const csv = enc.encode(blocksToCsv(doc))
      const bom = new Uint8Array([0xef, 0xbb, 0xbf])
      const out = new Uint8Array(bom.length + csv.length)
      out.set(bom, 0)
      out.set(csv, bom.length)
      return out
    }
    case 'md':
      return enc.encode(blocksToMarkdown(doc))
    case 'txt':
      return enc.encode(blocksToText(doc))
    case 'html':
      return enc.encode(blocksToHtmlDocument(doc))
    case 'json':
      return enc.encode(blocksToJson(doc))
    case 'docx':
      return buildDocx(doc.blocks as DocxBlock[])
    case 'xlsx':
      return buildXlsx(sheetsFromDoc(doc))
  }
}

/** The file name the export suggests: the asked name cleaned of the
    characters no file system likes, with the format's extension. */
export function sanitizeFileName(name: string, format: ExportFormat): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
  // row 78: CON, NUL, COM1... are device names on Windows, even with an extension
  const base = cleaned ? portableFileName(cleaned, 'export') : 'export'
  const ext = EXPORT_EXTENSION[format]
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`
}