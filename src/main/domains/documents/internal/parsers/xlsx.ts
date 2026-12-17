/**
 * XLSX: sharedStrings + every worksheet (row 52; the rows field keeps the first). Randurile devin string[][];
 * formulele sunt reprezentate prin valoarea cached din <v> (plan: M2).
 * ZIP-ul e citit cu docs/zip.ts (node:zlib, zero dependinte externe).
 */
import { OFFICE_ZIP_CAPS, readZip } from './zip'
import { decodeXml } from './xmlText'

export interface XlsxResult {
  /** Row 52: EVERY sheet, each under a `[Sheet N: name]` line, cells
      separated by " | " (the agent anchors its answers to sheet and column) */
  text: string
  sheets: number
  /** the rows of the FIRST sheet (extract_table and the table view) */
  rows: string[][]
  /** row 52: every sheet with its name and rows, in workbook order */
  sheetList: { name: string; rows: string[][] }[]
}

export function parseXlsx(buf: Buffer): XlsxResult {
  // audit 55 zone 3 (F2): the decompression caps of office documents
  const zip = readZip(buf, OFFICE_ZIP_CAPS)
  if (!zip.has('xl/workbook.xml')) throw new Error('XLSX: xl/workbook.xml is missing (not an Excel document?)')

  const shared = parseSharedStrings(zip.get('xl/sharedStrings.xml')?.toString('utf8') ?? '')
  const wb = zip.get('xl/workbook.xml')!.toString('utf8')
  const rels = zip.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? ''

  // numaram sheet-urile din workbook
  const sheetTags = wb.match(/<sheet[\s>]/g)?.length ?? 0

  // row 52: every <sheet> of the workbook, in order: r:id -> target through
  // the rels; a sheet whose part is missing is skipped
  const sheetList: { name: string; rows: string[][] }[] = []
  const budget: CellBudget = { left: XLSX_MAX_CELLS }
  const sheetRe = /<sheet\s([^>]*?)\/?>/g
  let sm: RegExpExecArray | null
  while ((sm = sheetRe.exec(wb)) !== null) {
    const attrs = sm[1]
    const id = /\br:id="([^"]+)"/.exec(attrs)?.[1]
    const name = decodeXml(/\bname="([^"]*)"/.exec(attrs)?.[1] ?? `Sheet${sheetList.length + 1}`)
    if (!id) continue
    const target = new RegExp(`<Relationship\\s[^>]*Id="${escapeRe(id)}"[^>]*Target="([^"]+)"`).exec(rels)?.[1]
    const path = target ? resolveTarget(target) : undefined
    if (!path || !zip.has(path)) continue
    sheetList.push({ name, rows: parseWorksheet(zip.get(path)!.toString('utf8'), shared, budget) })
  }
  if (sheetList.length === 0) {
    // fallback: the first sheetN.xml of the archive, as before
    // row 85 (F26): by sheet NUMBER (sheet2 before sheet10), not as text
    const sheetNo = (k: string): number => Number(/(\d+)\.xml$/.exec(k)?.[1] ?? Infinity)
    const fallback = [...zip.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort((a, b) => sheetNo(a) - sheetNo(b))
    if (!fallback[0]) throw new Error('XLSX: no worksheet found in the archive')
    sheetList.push({ name: 'Sheet1', rows: parseWorksheet(zip.get(fallback[0])!.toString('utf8'), shared, budget) })
  }

  // randuri afisabile ca text pentru preview/context: celule separate prin " | ";
  // row 52: one labelled block per sheet, so no sheet is silently dropped
  const text = sheetList
    .map((sh, i) => [`[Sheet ${i + 1}: ${sh.name}]`, ...sh.rows.map((r) => r.join(' | '))].join('\n'))
    .join('\n\n')
  return { text, sheets: Math.max(sheetTags, sheetList.length), rows: sheetList[0].rows, sheetList }
}

function resolveTarget(target: string): string {
  let t = target.startsWith('/') ? target.slice(1) : target
  if (!t.startsWith('xl/')) t = `xl/${t}`
  return t
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = []
  const siRe = /<si>([\s\S]*?)<\/si>/g
  let m: RegExpExecArray | null
  while ((m = siRe.exec(xml)) !== null) {
    // un <si> poate avea mai multe ruluri <t> (rich text): le concatenam
    let text = ''
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
    let t: RegExpExecArray | null
    while ((t = tRe.exec(m[1])) !== null) text += decodeXml(t[1])
    out.push(text)
  }
  return out
}

/** Audit 55 zone 3 (F1): Excel's last column is XFD (16384 columns). A cell
    reference beyond it is refused before any padding is allocated. */
export const XLSX_MAX_COLUMNS = 16384
/** Audit 55 zone 3 (F1): the cells of one workbook, gap padding included; a
    sparse sheet that would pad past this is refused instead of exhausting
    the main process's memory. */
export const XLSX_MAX_CELLS = 10_000_000

interface CellBudget {
  left: number
}

function spend(budget: CellBudget, n: number): void {
  budget.left -= n
  if (budget.left < 0) {
    throw new Error(`XLSX: the workbook has more than ${XLSX_MAX_CELLS} cells (gaps included); too large to read`)
  }
}

function parseWorksheet(xml: string, shared: string[], budget: CellBudget): string[][] {
  const rows: string[][] = []
  const rowRe = /<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g
  let m: RegExpExecArray | null
  while ((m = rowRe.exec(xml)) !== null) {
    const cells = parseCells(m[1], shared, budget)
    if (cells.length > 0) rows.push(cells)
  }
  return rows
}

function parseCells(xml: string, shared: string[], budget: CellBudget): string[] {
  const cells: string[] = []
  let col = -1 // urmarim ultima coloana ocupata ca sa umplem golurile
  const cellRe = /<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
  let m: RegExpExecArray | null
  while ((m = cellRe.exec(xml)) !== null) {
    const attrs = m[1]
    const inner = m[2] ?? ''
    const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1]
    if (ref) col = colFromRef(ref)
    else col++
    if (col >= XLSX_MAX_COLUMNS) {
      throw new Error(`XLSX: cell reference ${(ref ?? '').slice(0, 12)} is beyond the last column XFD`)
    }
    spend(budget, Math.max(0, col - cells.length) + 1)
    while (cells.length < col) cells.push('')
    cells.push(cellValue(attrs, inner, shared))
  }
  return cells
}

function cellValue(attrs: string, inner: string, shared: string[]): string {
  const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? 'n'
  const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1]
  switch (type) {
    case 's': {
      // shared string: indexul din <v>; formulele au tot <v> cached
      const idx = v ? parseInt(v, 10) : NaN
      return Number.isInteger(idx) && idx >= 0 && idx < shared.length ? shared[idx] : ''
    }
    case 'inlineStr': {
      let text = ''
      const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
      let t: RegExpExecArray | null
      while ((t = tRe.exec(inner)) !== null) text += decodeXml(t[1])
      return text
    }
    case 'str':
      // rezultatul (text) unei formule: valoarea cached din <v>
      return v ? decodeXml(v) : ''
    case 'b':
      return v === '1' ? 'TRUE' : 'FALSE'
    default:
      // numeric (sau lipsa t): valoarea cache-ta, exact cum o vede utilizatorul
      return v ? decodeXml(v) : ''
  }
}

function colFromRef(ref: string): number {
  // more than 3 letters is always past XFD; stop before the number grows
  if (ref.length > 3) return Number.MAX_SAFE_INTEGER
  let n = 0
  for (const ch of ref) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
