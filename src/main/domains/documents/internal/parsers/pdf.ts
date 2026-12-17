/**
 * Parser PDF nativ, scris de la zero (plan: M2), doar cu built-in-uri Node:
 * node:zlib pentru FlateDecode, tokenizare de content streams, extragerea
 * operatorilor de text Tj / TJ / ' / ".
 *
 * Limitiile scope-ului M2 (documentate, nughicite):
 * - xref-ul este ignorat: obiectele sunt gasite scanand "N 0 obj ... endobj";
 * - fonturile cu encoding Identity-H sau CMap-uri ToUnicode nu pot fi
 *   mapate la Unicode fara poppler: pentru astfel de PDF-uri se incearca
 *   fallback-ul pe binarul pdftotext (execFile) daca exista in PATH;
 * - object streams complicate (PDF >= 1.5) pot ascunde pagini: daca nu se
 *   gaseste nicio pagina si pdftotext exista, se foloseste fallback-ul;
 * - PDF-uri scanate: pagini fara niciun operator de text -> scanned: true
 *   (OCR-ul este in afara scope-ului si se spune acest lucru);
 * - PDF-uri criptate (/Encrypt): eroare clara, niciodata gol tacut.
 */
import { inflateRawSync, inflateSync } from 'node:zlib'
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export interface PdfResult {
  text: string
  pages: number
  scanned: boolean
  /** true cand textul vine din fallback-ul pdftotext, nu din parserul nativ */
  viaFallback: boolean
}

interface PdfObject {
  dict: string
  /** stream-ul decomprimat; null daca nu are stream sau nu putea fi decodat */
  decoded: Buffer | null
}

/** Detecteaza fonturi care nu pot fi decodate nativ (Identity-H / ToUnicode). */
export function detectComplexFonts(buf: Buffer, objects?: Map<number, PdfObject>): boolean {
  const raw = buf.toString('latin1')
  if (hasComplexFontMarkers(raw)) return true
  if (objects) {
    for (const o of objects.values()) {
      if (o.decoded && hasComplexFontMarkers(o.decoded.toString('latin1'))) return true
    }
  }
  return false
}

function hasComplexFontMarkers(s: string): boolean {
  return s.includes('/Identity-H') || s.includes('/ToUnicode')
}

export function pdftotextAvailable(): boolean {
  // row 78: PATH is ';'-separated on Windows (C:\\... holds a ':') and the
  // binary is pdftotext.exe there
  const dirs = (process.env.PATH ?? '').split(delimiter)
  const name = process.platform === 'win32' ? 'pdftotext.exe' : 'pdftotext'
  return dirs.some((d) => {
    if (!d) return false
    const bin = join(d.replace(/^"(.*)"$/, '$1'), name)
    try {
      accessSync(bin, constants.X_OK)
      return existsSync(bin)
    } catch {
      return false
    }
  })
}

/** Ruleaza pdftotext pe un fisier; orice eroare intoarce '' (apelantul decide). */
export function runPdftotext(pdfPath: string): Promise<string> {
  return new Promise((resolve) => {
    execFile('pdftotext', ['-layout', pdfPath, '-'], { timeout: 15000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      resolve(err ? '' : stdout)
    })
  })
}

export async function parsePdf(buf: Buffer, pdfPath?: string): Promise<PdfResult> {
  const raw = buf.toString('latin1')
  if (!raw.startsWith('%PDF')) throw new Error('Not a PDF file (missing %PDF header)')
  if (hasEncryptDictionary(raw)) {
    throw new Error('PDF is encrypted: password-protected PDFs are not supported (OCR/decryption is out of scope)')
  }

  const objects = scanObjects(buf, raw)
  const complexFonts = detectComplexFonts(buf, objects)
  const pageOrder = findPageOrder(objects)
  const native = extractPages(objects, pageOrder)

  // scanat: pagini decodezabile dar fara niciun operator de text pe niciuna
  if (native.decodable > 0 && native.textOps === 0) {
    return { text: '', pages: pageOrder.length, scanned: true, viaFallback: false }
  }

  // fallback pdftotext pentru fonturi complexe sau structura nativa nededecodabila
  const needsFallback = complexFonts || (pageOrder.length === 0) || native.decodable === 0
  if (needsFallback && pdfPath) {
    if (pdftotextAvailable()) {
      const out = await runPdftotext(pdfPath)
      if (out.trim().length > 0) {
        const pages = pageOrder.length > 0 ? pageOrder.length : (out.match(/\f/g)?.length ?? 0) + 1
        return { text: out.trim(), pages, scanned: false, viaFallback: true }
      }
      if (complexFonts) {
        throw new Error(
          'PDF uses Identity-H/ToUnicode fonts and the pdftotext fallback returned no text; the file may need OCR or a different tool',
        )
      }
    } else if (complexFonts || pageOrder.length === 0) {
      throw new Error(
        'PDF needs the pdftotext fallback (complex fonts or compressed structure) but pdftotext is not in PATH; install poppler-utils',
      )
    }
  }

  if (pageOrder.length === 0) {
    throw new Error('PDF: no page objects found; the structure may use compressed object streams')
  }
  if (native.decodable === 0) {
    throw new Error('PDF: could not decode any page content stream (unsupported filters?)')
  }
  return { text: native.text, pages: pageOrder.length, scanned: false, viaFallback: false }
}

/**
 * Audit 55 zone 3 (F9): only a real encryption entry counts. Stream bodies
 * (page text, fonts, images) are cut out first, so a document that merely
 * talks about "/Encrypt" is not refused; the trailer and an xref stream's
 * dictionary stay outside stream data, so a genuine /Encrypt is still seen.
 * The key must be followed by its value (an indirect reference or a direct
 * dictionary), which a string such as "(the /Encrypt key)" is not.
 */
export function hasEncryptDictionary(raw: string): boolean {
  const outsideStreams = raw.replace(/(^|[\r\n])stream(\r\n|\r|\n)[\s\S]*?endstream/g, '$1stream endstream')
  return /\/Encrypt\s*(?:\d+\s+\d+\s+R\b|<<)/.test(outsideStreams)
}

/* ---------------- scanare obiecte ---------------- */

/** Audit 55 zone 3 (F3): one FlateDecode stream inflates to at most this many
    bytes, and one document to at most PDF_MAX_INFLATE_TOTAL. A stream over the
    budget counts as undecodable (the "could not decode" path), never as an
    allocation the 10 MB on-disk gate failed to bound. */
export const PDF_MAX_INFLATE_STREAM = 32 * 1024 * 1024
export const PDF_MAX_INFLATE_TOTAL = 128 * 1024 * 1024

interface InflateBudget {
  left: number
}

function scanObjects(buf: Buffer, raw: string): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>()
  const budget: InflateBudget = { left: PDF_MAX_INFLATE_TOTAL }
  const re = /(\d+)\s+\d+\s+obj\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    const num = parseInt(m[1], 10)
    if (objects.has(num)) continue // prima aparitie (falsa in date binare) nu il suprascrie
    const bodyStart = m.index + m[0].length
    const bodyEnd = raw.indexOf('endobj', bodyStart)
    if (bodyEnd < 0) continue
    const body = raw.slice(bodyStart, bodyEnd)
    const streamStart = findStreamStart(body)
    // row 85 (F27): the scan resumes AFTER this object (its stream data
    // included): an "N 0 obj" byte pattern inside it is never an object
    re.lastIndex = Math.max(re.lastIndex, bodyEnd + 'endobj'.length)
    if (streamStart < 0) {
      objects.set(num, { dict: body, decoded: null })
      continue
    }
    const dict = body.slice(0, streamStart)
    // datele binare se taie din buffer-ul original (string-ul latin1 pastrand valorile
    // octetilor 0-255, dar taierile se fac pe pozitii identice in raw si buf)
    const dataStart = skipStreamEol(raw, bodyStart + streamStart + 'stream'.length)
    const endStream = raw.indexOf('endstream', dataStart)
    const rawStream =
      endStream > dataStart ? buf.subarray(dataStart, endStream) : buf.subarray(dataStart, bodyStart + body.length)
    if (endStream > dataStart) re.lastIndex = Math.max(re.lastIndex, endStream)
    objects.set(num, { dict, decoded: decodeStream(dict, rawStream, budget) })
  }
  return objects
}

function findStreamStart(body: string): number {
  // cuvantul-cheie "stream" incepe la inceputul liniei, urmat de EOL
  let idx = -1
  while ((idx = body.indexOf('stream', idx + 1)) >= 0) {
    const before = idx === 0 ? '\n' : body[idx - 1]
    if (before !== '\n' && before !== '\r') continue
    const after = body.slice(idx + 6, idx + 8)
    if (after.startsWith('\r\n') || after.startsWith('\n') || after.startsWith('\r')) return idx
  }
  return -1
}

function skipStreamEol(raw: string, pos: number): number {
  if (raw.startsWith('\r\n', pos)) return pos + 2
  if (raw[pos] === '\n' || raw[pos] === '\r') return pos + 1
  return pos
}

function decodeStream(dict: string, rawStream: Buffer, budget: InflateBudget): Buffer | null {
  if (/\/(DCT|JPX|CCITTFax|JBIG)Decode/.test(dict)) return null // imagini: nu contin text
  if (!dict.includes('FlateDecode')) return rawStream // filtru inexistent sau necunoscut: datele brute
  const maxOutputLength = Math.min(PDF_MAX_INFLATE_STREAM, budget.left)
  if (maxOutputLength <= 0) return null // the document's budget is spent
  let out: Buffer | null
  try {
    out = inflateSync(rawStream, { maxOutputLength })
  } catch {
    try {
      out = inflateRawSync(rawStream, { maxOutputLength })
    } catch {
      out = null // stream corupt (sau peste buget): pagina ramane fara content decodat
    }
  }
  if (out) budget.left -= out.length
  return out
}

/* ---------------- pagini ---------------- */

function findPageOrder(objects: Map<number, PdfObject>): number[] {
  // incearcam arborele Catalog -> Pages -> Kids, ca ordinea sa fie cea de tipar
  let catalog: PdfObject | undefined
  for (const o of objects.values()) {
    if (/\/Type\s*\/Catalog\b/.test(o.dict)) {
      catalog = o
      break
    }
  }
  const rootRef = catalog ? /\/Pages\s+(\d+)\s+\d+\s+R/.exec(catalog.dict)?.[1] : undefined
  if (rootRef) {
    const ordered: number[] = []
    const visited = new Set<number>()
    const walk = (num: number, depth: number): void => {
      if (depth > 30 || visited.has(num)) return
      visited.add(num)
      const o = objects.get(num)
      if (!o) return
      if (/\/Type\s*\/Pages\b/.test(o.dict)) {
        const kids = /\/Kids\s*\[([\s\S]*?)\]/.exec(o.dict)?.[1] ?? ''
        const refs = kids.matchAll(/(\d+)\s+\d+\s+R/g)
        for (const r of refs) walk(parseInt(r[1], 10), depth + 1)
      } else if (/\/Type\s*\/Page\b/.test(o.dict)) {
        ordered.push(num)
      }
    }
    walk(parseInt(rootRef, 10), 0)
    if (ordered.length > 0) return ordered
  }
  // fallback: paginile in ordinea numerelor de obiect
  const out: number[] = []
  for (const [num, o] of objects) {
    if (/\/Type\s*\/Page\b/.test(o.dict)) out.push(num)
  }
  return out.sort((a, b) => a - b)
}

interface NativeExtract {
  text: string
  decodable: number
  textOps: number
}

function extractPages(objects: Map<number, PdfObject>, pageOrder: number[]): NativeExtract {
  const pageTexts: string[] = []
  let decodable = 0
  let textOps = 0
  for (const num of pageOrder) {
    const o = objects.get(num)
    if (!o) continue
    const contents = pageContents(objects, o)
    let pageFragments: string[] = []
    let hasStream = false
    for (const c of contents) {
      hasStream = true
      const r = tokenizeContent(c.toString('latin1'))
      pageFragments = pageFragments.concat(r.fragments)
      textOps += r.textOps
    }
    if (hasStream) decodable++
    const joined = pageFragments
      .join('')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .trim()
    if (joined.length > 0) pageTexts.push(joined)
  }
  return { text: pageTexts.join('\n'), decodable, textOps }
}

function pageContents(objects: Map<number, PdfObject>, page: PdfObject): Buffer[] {
  const m = /\/Contents\s*(\d+)\s+\d+\s+R|\/Contents\s*\[([\s\S]*?)\]/.exec(page.dict)
  if (!m) return []
  const refs: number[] = []
  if (m[1]) refs.push(parseInt(m[1], 10))
  else {
    for (const r of m[2].matchAll(/(\d+)\s+\d+\s+R/g)) refs.push(parseInt(r[1], 10))
  }
  const out: Buffer[] = []
  for (const num of refs) {
    const d = objects.get(num)?.decoded
    if (d) out.push(d)
  }
  return out
}

/* ---------------- tokenizare content stream ---------------- */

interface TokenizeResult {
  fragments: string[]
  textOps: number
}

type Operand = { kind: 'string'; value: string } | { kind: 'array'; items: (string | number)[] } | number

function tokenizeContent(content: string): TokenizeResult {
  const n = content.length
  const stack: Operand[] = []
  const fragments: string[] = []
  let textOps = 0
  let i = 0

  const popString = (): string | null => {
    const top = stack[stack.length - 1]
    if (top && typeof top === 'object' && top.kind === 'string') return top.value
    return null
  }

  while (i < n) {
    const ch = content[i]
    if (ch === '\0' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r' || ch === ' ') {
      i++
      continue
    }
    if (ch === '%') {
      // comment: pana la sfarsitul liniei
      while (i < n && content[i] !== '\r' && content[i] !== '\n') i++
      continue
    }
    if (ch === '(') {
      const r = parseLiteralString(content, i)
      stack.push({ kind: 'string', value: r.value })
      i = r.end
      continue
    }
    if (ch === '<') {
      if (content[i + 1] === '<') {
        // dict inline (foarte rar in content streams): sarim peste el
        const close = content.indexOf('>>', i + 2)
        i = close >= 0 ? close + 2 : n
        continue
      }
      const r = parseHexString(content, i)
      stack.push({ kind: 'string', value: r.value })
      i = r.end
      continue
    }
    if (ch === '[') {
      const r = parseArray(content, i)
      stack.push(r.value)
      i = r.end
      continue
    }
    if (ch === ']' || ch === '{' || ch === '}' || ch === '/' || ch === ')' || ch === '>') {
      i++ // delimitatori sau nume: nu sunt operanzi de text
      continue
    }
    if (/[-+0-9./]/.test(ch)) {
      const m = /^[-+]?(?:\d+\.?\d*|\.\d+)/.exec(content.slice(i, i + 32))
      if (m) {
        stack.push(parseFloat(m[0]))
        i += m[0].length
        continue
      }
      i++
      continue
    }
    // cuvant-cheie = operator
    const m = /^[^\s()<>[\]{}\/%]+/.exec(content.slice(i, i + 16))
    if (!m) {
      i++
      continue
    }
    const op = m[0]
    i += op.length
    if (op === 'Tj') {
      const s = popString()
      if (s !== null) {
        fragments.push(s)
        textOps++
      }
    } else if (op === 'TJ') {
      const top = stack[stack.length - 1]
      if (top && typeof top === 'object' && top.kind === 'array') {
        for (const item of top.items) {
          if (typeof item === 'string') fragments.push(item)
          // numerele din TJ sunt deplasari/kerning: sunt ignorate (plan: M2)
        }
        textOps++
      }
    } else if (op === "'" || op === '"') {
      const s = popString()
      if (s !== null) {
        fragments.push('\n' + s)
        textOps++
      }
    } else if (op === 'T*') {
      if (fragments.length > 0) fragments.push('\n')
    } else if (op === 'BI') {
      // inline image: sarim peste datele binare pana la "EI"
      const ei = content.indexOf('EI', i)
      i = ei >= 0 ? ei + 2 : n
    }
    stack.length = 0 // operatorii isi consuma operanzii; golim stiva dupa fiecare
  }
  return { fragments, textOps }
}

function parseLiteralString(content: string, start: number): { value: string; end: number } {
  const n = content.length
  let i = start + 1
  let depth = 1
  const bytes: number[] = []
  while (i < n && depth > 0) {
    const ch = content[i]
    if (ch === '\\') {
      const nx = content[i + 1]
      if (nx === 'n') bytes.push(10)
      else if (nx === 'r') bytes.push(13)
      else if (nx === 't') bytes.push(9)
      else if (nx === 'b') bytes.push(8)
      else if (nx === 'f') bytes.push(12)
      else if (nx === '(') bytes.push(40)
      else if (nx === ')') bytes.push(41)
      else if (nx === '\\') bytes.push(92)
      else if (nx >= '0' && nx <= '7') {
        // secventa octala: 1-3 cifre
        let val = 0
        let digits = 0
        let j = i + 1
        while (j < n && digits < 3 && content[j] >= '0' && content[j] <= '7') {
          val = val * 8 + (content.charCodeAt(j) - 48)
          digits++
          j++
        }
        bytes.push(val & 0xff)
        i = j - 1
      } else if (nx === '\r') {
        // continuation de linie: daca \r\n, sarim peste ambele
        i += content[i + 2] === '\n' ? 2 : 1
        continue
      } else if (nx === '\n') {
        i++
        continue
      } else if (nx !== undefined) {
        bytes.push(nx.charCodeAt(0))
      }
      i += 2
      continue
    }
    if (ch === '(') {
      depth++
      bytes.push(40)
    } else if (ch === ')') {
      depth--
      if (depth === 0) {
        i++
        break
      }
      bytes.push(41)
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff)
    }
    i++
  }
  return { value: Buffer.from(bytes).toString('latin1'), end: i }
}

function parseHexString(content: string, start: number): { value: string; end: number } {
  const n = content.length
  let i = start + 1
  const bytes: number[] = []
  let nibble = -1
  while (i < n && content[i] !== '>') {
    const c = content[i]
    const v = hexVal(c)
    if (v >= 0) {
      if (nibble < 0) nibble = v
      else {
        bytes.push((nibble << 4) | v)
        nibble = -1
      }
    }
    // alte caractere sunt ignorate (specia permite only whitespace intre zecimale)
    i++
  }
  if (i < n) i++ // sarim peste '>'
  return { value: Buffer.from(bytes).toString('latin1'), end: i }
}

function hexVal(c: string): number {
  const code = c.charCodeAt(0)
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 65 && code <= 70) return code - 55
  if (code >= 97 && code <= 102) return code - 87
  return -1
}

function parseArray(content: string, start: number): { value: Operand; end: number } {
  const n = content.length
  let i = start + 1
  const items: (string | number)[] = []
  let depth = 1
  while (i < n) {
    const ch = content[i]
    if (ch === '\0' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r' || ch === ' ') {
      i++
      continue
    }
    if (ch === ']') {
      i++
      depth--
      if (depth === 0) break
      continue
    }
    if (ch === '(') {
      const r = parseLiteralString(content, i)
      items.push(r.value)
      i = r.end
      continue
    }
    if (ch === '<' && content[i + 1] !== '<') {
      const r = parseHexString(content, i)
      items.push(r.value)
      i = r.end
      continue
    }
    if (ch === '[') {
      // imbricare rara in TJ: concatenam. Audit 55 zone 3 (F11): iterative
      // (a depth counter, not recursion), so thousands of nested '[' cannot
      // overflow the stack; the items are flattened exactly as before
      depth++
      i++
      continue
    }
    const m = /^[-+]?(?:\d+\.?\d*|\.\d+)/.exec(content.slice(i, i + 32))
    if (m) {
      items.push(parseFloat(m[0]))
      i += m[0].length
      continue
    }
    i++
  }
  return { value: { kind: 'array', items }, end: i }
}
