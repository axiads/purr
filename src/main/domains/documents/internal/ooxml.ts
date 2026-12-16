/**
 * Row 64 part 2: DOCX and XLSX written by purr itself as Office Open XML,
 * on the zip writer next door (node:zlib, zero dependencies). "Minimal" is
 * the row's word: enough parts for Word/Excel to open the file and for
 * purr's own readers (parsers/docx.ts, parsers/xlsx.ts) to read the text
 * and the table cells back - headings, paragraphs, lists, bold/italic,
 * tables in docx; sheets from tables, numbers as numbers in xlsx.
 *
 * Images are deliberately NOT part of the minimal writer (the row marks
 * them optional); everything is text and tables.
 */
import { writeZip, type ZipFileInput } from './zipWriter'

/* ---------------- shared XML helpers ---------------- */

/** Escapes the five XML entities; also drops the control characters an
    XML 1.0 document may not carry (a stray \x00 would make it unreadable). */
export function escXml(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

const XML_PROLOG = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const enc = new TextEncoder()

/* ---------------- DOCX ---------------- */

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
/** the SpreadsheetML namespace: workbook, worksheets and styles live in it
    (Excel refuses a workbook in the WordprocessingML namespace) */
const S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

interface DocRun {
  text: string
  bold: boolean
  italic: boolean
}

/** The inline markdown the writers understand: **bold** / __bold__,
    *italic* / _italic_ and `code`. The markers must hug the text (no space
    inside) and the underscore forms must stand at word edges, so a
    snake_case_name or a lone '2 * 3 * 4' stays literal text. Groups: 1-2
    bold, 3-4 italic, 5 code. */
export const INLINE_MD_RE =
  /\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*|(?<!\w)__(?=\S)([\s\S]+?)(?<=\S)__(?!\w)|(?<![\w*])\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?![\w*])|(?<!\w)_(?=[^\s_])([^_\n]+?)(?<=[^\s_])_(?!\w)|`([^`\n]+)`/g

/** The text with the inline markers removed (every format but md/docx). */
export function stripInlineMarkdown(text: string): string {
  return text.replace(INLINE_MD_RE, (_m, b1, b2, i1, i2, c) => b1 ?? b2 ?? i1 ?? i2 ?? c ?? '')
}

/** Splits inline markdown emphasis into runs; the text around them stays
    plain. Single pass, left to right; nested markers are not a thing. */
function splitInlineRuns(text: string): DocRun[] {
  const runs: DocRun[] = []
  const re = new RegExp(INLINE_MD_RE.source, 'g')
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) runs.push({ text: text.slice(last, m.index), bold: false, italic: false })
    const bold = m[1] ?? m[2]
    const italic = m[3] ?? m[4]
    if (bold !== undefined) runs.push({ text: bold, bold: true, italic: false })
    else if (italic !== undefined) runs.push({ text: italic, bold: false, italic: true })
    else runs.push({ text: m[5] ?? '', bold: false, italic: false })
    last = m.index + m[0].length
  }
  if (last < text.length) runs.push({ text: text.slice(last), bold: false, italic: false })
  return runs.length > 0 ? runs : [{ text: '', bold: false, italic: false }]
}

function docRunXml(r: DocRun): string {
  const rPr = r.bold || r.italic ? `<w:rPr>${r.bold ? '<w:b/>' : ''}${r.italic ? '<w:i/>' : ''}</w:rPr>` : ''
  return `<w:r>${rPr}<w:t xml:space="preserve">${escXml(r.text)}</w:t></w:r>`
}

function runsXml(text: string, forceBold = false): string {
  return splitInlineRuns(text)
    .map((r) => docRunXml(forceBold ? { ...r, bold: true } : r))
    .join('')
}

export interface DocxBlock {
  kind: 'heading' | 'paragraph' | 'list' | 'table'
  level?: number
  ordered?: boolean
  items?: string[]
  header?: string[]
  rows?: string[][]
  text?: string
}

function docxParagraphXml(b: DocxBlock): string {
  if (b.kind === 'heading') {
    const lvl = Math.min(Math.max(b.level ?? 1, 1), 6)
    return `<w:p><w:pPr><w:pStyle w:val="Heading${lvl}"/></w:pPr>${runsXml(b.text ?? '')}</w:p>`
  }
  if (b.kind === 'list') {
    // numId 1 = bullets, 2 = decimal (numbering.xml below defines both)
    const numId = b.ordered ? 2 : 1
    const items = b.items ?? []
    return items
      .map((it) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr>${runsXml(it)}</w:p>`)
      .join('')
  }
  if (b.kind === 'table') {
    const borders =
      '<w:tblBorders>' +
      ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
        .map((s) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`)
        .join('') +
      '</w:tblBorders>'
    const cellXml = (t: string, head: boolean): string => {
      if (head) return `<w:tc><w:p>${runsXml(t, true)}</w:p></w:tc>`
      return `<w:tc><w:p>${runsXml(t)}</w:p></w:tc>`
    }
    // every row padded to the widest one: a w:tr needs at least one w:tc,
    // and the w:tblGrid (required by the schema) names one column each
    const all = [...(b.header ? [b.header] : []), ...(b.rows ?? [])]
    const width = Math.max(1, ...all.map((r) => r.length))
    const pad = (r: string[]): string[] => [...r, ...Array(Math.max(0, width - r.length)).fill('')]
    const rowXml = (cells: string[], head: boolean): string => {
      const body = pad(cells).map((c) => cellXml(c, head)).join('')
      return `<w:tr>${body}</w:tr>`
    }
    const tableRows: string[] = []
    if (b.header) tableRows.push(rowXml(b.header, true))
    for (const r of b.rows ?? []) tableRows.push(rowXml(r, false))
    if (tableRows.length === 0) return ''
    const colW = Math.floor(9000 / width)
    const grid = `<w:tblGrid>${`<w:gridCol w:w="${colW}"/>`.repeat(width)}</w:tblGrid>`
    // an empty paragraph after the table: Word merges two adjacent tables
    // otherwise, and a body may not end in a table before w:sectPr
    return `<w:tbl><w:tblPr>${borders}<w:tblW w:w="0" w:type="auto"/></w:tblPr>${grid}${tableRows.join('')}</w:tbl><w:p/>`
  }
  return `<w:p>${runsXml(b.text ?? '')}</w:p>`
}

const NUMBERING_XML =
  XML_PROLOG +
  `<w:numbering xmlns:w="${W_NS}">` +
  '<w:abstractNum w:abstractNumId="0">' +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="\u2022"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>' +
  '</w:abstractNum>' +
  '<w:abstractNum w:abstractNumId="1">' +
  '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>' +
  '</w:abstractNum>' +
  '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
  '<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>' +
  '</w:numbering>'

/** The minimal styles part: Normal plus Heading1-6 (bold, stepped
    sizes), so the pStyle of a heading paragraph names a style Word knows
    (without it every heading renders as body text). */
const STYLES_XML =
  XML_PROLOG +
  `<w:styles xmlns:w="${W_NS}">` +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="120"/></w:pPr><w:rPr><w:sz w:val="22"/></w:rPr></w:style>' +
  [40, 32, 28, 26, 24, 22]
    .map(
      (sz, i) =>
        `<w:style w:type="paragraph" w:styleId="Heading${i + 1}"><w:name w:val="heading ${i + 1}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
        `<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${i}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${sz}"/></w:rPr></w:style>`,
    )
    .join('') +
  '</w:styles>'

/** Builds a .docx from blocks; the result reads back through
    parsers/docx.ts (one line of text per paragraph; table cells arrive as
    their own lines, which is what the reader's </w:p> split gives). */
export function buildDocx(blocks: DocxBlock[]): Uint8Array {
  const body = blocks.map(docxParagraphXml).join('')
  const document =
    XML_PROLOG +
    `<w:document xmlns:w="${W_NS}"><w:body>${body}` +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>' + // A4
    '</w:body></w:document>'
  const files: ZipFileInput[] = [
    {
      name: '[Content_Types].xml',
      data: enc.encode(
        XML_PROLOG +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
          '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
          '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
          '</Types>',
      ),
    },
    {
      name: '_rels/.rels',
      data: enc.encode(
        XML_PROLOG +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
          '</Relationships>',
      ),
    },
    {
      name: 'word/_rels/document.xml.rels',
      data: enc.encode(
        XML_PROLOG +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
          '</Relationships>',
      ),
    },
    { name: 'word/document.xml', data: enc.encode(document) },
    { name: 'word/numbering.xml', data: enc.encode(NUMBERING_XML) },
    { name: 'word/styles.xml', data: enc.encode(STYLES_XML) },
  ]
  return writeZip(files)
}

/* ---------------- XLSX ---------------- */

/** Excel's sheet-name rules: no : \ / ? * [ ], at most 31 characters, not
    empty, unique within the workbook. */
export function sanitizeSheetName(name: string, index: number, taken: Set<string>): string {
  let n = name.replace(/[:\\/?*[\]]/g, ' ').trim().slice(0, 31)
  if (!n) n = `Sheet${index + 1}`
  let candidate = n
  let k = 2
  while (taken.has(candidate)) {
    const suffix = ` (${k})`
    candidate = n.slice(0, 31 - suffix.length) + suffix
    k++
  }
  taken.add(candidate)
  return candidate
}

function colRef(index: number): string {
  let n = index
  let out = ''
  do {
    out = String.fromCharCode(65 + (n % 26)) + out
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return out
}

function isNumericCell(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function cellXml(col: number, row: number, value: unknown): string {
  const ref = `${colRef(col)}${row}`
  if (isNumericCell(value)) return `<c r="${ref}"><v>${value}</v></c>`
  const text = value === null || value === undefined ? '' : String(value)
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escXml(text)}</t></is></c>`
}

/** A sheet is rows of cells; a cell is a number (written as a number, the
    row's "numbers as numbers") or text (inlineStr, no sharedStrings part
    needed). A row with no cells is left out (row numbers stay as given). */
export function buildXlsx(sheets: { name: string; rows: unknown[][] }[]): Uint8Array {
  const taken = new Set<string>()
  const names = sheets.map((s, i) => sanitizeSheetName(s.name, i, taken))
  const worksheet = (rows: unknown[][]): string => {
    const rowXml = rows
      .map((row, ri) => {
        const cells = row.map((v, ci) => cellXml(ci, ri + 1, v)).join('')
        return cells ? `<row r="${ri + 1}">${cells}</row>` : ''
      })
      .join('')
    return XML_PROLOG + `<worksheet xmlns="${S_NS}"><sheetData>${rowXml}</sheetData></worksheet>`
  }
  const files: ZipFileInput[] = [
    {
      name: '[Content_Types].xml',
      data: enc.encode(
        XML_PROLOG +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
          '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
          '</Types>',
      ),
    },
    {
      name: '_rels/.rels',
      data: enc.encode(
        XML_PROLOG +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>',
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: enc.encode(
        XML_PROLOG +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
          `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
          '</Relationships>',
      ),
    },
    {
      name: 'xl/workbook.xml',
      data: enc.encode(
        XML_PROLOG +
          `<workbook xmlns="${S_NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
          names.map((n, i) => `<sheet name="${escXml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
          '</sheets></workbook>',
      ),
    },
    ...sheets.map((s, i): ZipFileInput => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: enc.encode(worksheet(s.rows)) })),
    {
      name: 'xl/styles.xml',
      data: enc.encode(
        XML_PROLOG +
          `<styleSheet xmlns="${S_NS}">` +
          '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
          '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
          '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
          '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
          '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
          '</styleSheet>',
      ),
    },
  ]
  return writeZip(files)
}