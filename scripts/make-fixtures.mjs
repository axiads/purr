#!/usr/bin/env node
/**
 * Generează fixture-uri binare minime și valide (plan: M2) în tests/fixtures/:
 * .pdf (simplu pe 2 pagini, scanat, stricat, Identity-H, criptat), .docx, .xlsx, .csv.
 * Toți bytes sunt construiți manual, doar cu built-in-uri Node (node:zlib, node:fs,
 * node:path): nicio bibliotecă externă. Fixuri deterministe (timestamp DOS fix).
 *
 * Rulare: node scripts/make-fixtures.mjs
 *
 * Row 52: the builders are exported too (buildPdf, buildZip and the small
 * textPdf / scannedPdf / docxFromParagraphs / xlsxFromSheets helpers), so
 * scripts/eval-agent.mjs builds its fixtures with the same code; the files
 * under tests/fixtures are written only when this script runs directly.
 */
import { deflateRawSync, deflateSync, crc32 } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures')
// row 52: imported as a module (eval-agent.mjs) nothing is written
const isMain = typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) mkdirSync(outDir, { recursive: true })

const written = []
const write = (name, data) => {
  if (!isMain) return
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1')
  writeFileSync(join(outDir, name), buf)
  written.push(`${name} (${buf.length} bytes)`)
}

/* ---------------- builder PDF ---------------- */

/**
 * Construce un PDF valid cu xref corect.
 * objects: [{ num, body }] unde body e string sau { dict, stream: Buffer, filters }.
 */
export function buildPdf(objects) {
  const offsets = new Map()
  let out = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n'
  const maxNum = Math.max(...objects.map((o) => o.num))
  for (let n = 1; n <= maxNum; n++) {
    const obj = objects.find((o) => o.num === n)
    offsets.set(n, out.length)
    if (!obj) {
      out += `${n} 0 obj\n<< >>\nendobj\n`
      continue
    }
    out += `${n} 0 obj\n`
    if (obj.body && typeof obj.body === 'object' && 'stream' in obj.body) {
      out += `${obj.body.dict}\nstream\n`
      // datele binare: adăugăm ca latin1 (octeții 0-255 se mapează 1:1)
      out += obj.body.stream.toString('latin1')
      out += '\nendstream\n'
    } else {
      out += `${obj.body}\n`
    }
    out += 'endobj\n'
  }
  const xrefStart = out.length
  out += `xref\n0 ${maxNum + 1}\n`
  out += '0000000000 65535 f \n'
  for (let n = 1; n <= maxNum; n++) {
    out += `${String(offsets.get(n)).padStart(10, '0')} 00000 n \n`
  }
  out += `trailer\n<< /Size ${maxNum + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  return out
}

const FONT_HELVETICA = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'

// simple.pdf: 2 pagini, font Helvetica, operanzi Tj / TJ / ' / " si hex string
const page1 = [
  'BT',
  '/F1 24 Tf',
  '72 720 Td',
  '(Hello PDF Worlds) Tj',
  '0 -36 Td',
  '[(Second ) (line via ) (TJ array)] TJ',
  '0 -36 Td',
  "(Apostrophe line) '",
  'ET',
].join('\n')
const page2 = [
  'BT',
  '/F1 18 Tf',
  '72 720 Td',
  '<48656C6C6F20486578> Tj',
  '0 -30 Td',
  '0 24 (Quote operator line) "',
  'ET',
].join('\n')
write(
  'simple.pdf',
  buildPdf([
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>' },
    {
      num: 3,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    },
    { num: 4, body: { dict: '<< /Length ' + deflateSync(Buffer.from(page1, 'latin1')).length + ' /Filter /FlateDecode >>', stream: deflateSync(Buffer.from(page1, 'latin1')) } },
    { num: 5, body: FONT_HELVETICA },
    {
      num: 6,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    },
    { num: 7, body: { dict: '<< /Length ' + deflateSync(Buffer.from(page2, 'latin1')).length + ' /Filter /FlateDecode >>', stream: deflateSync(Buffer.from(page2, 'latin1')) } },
  ]),
)

// scanned.pdf: 1 pagina care desenează doar o imagine, fara niciun operator de text
const scanContent = ['q', '595 0 0 842 0 0 cm', '/Im0 Do', 'Q'].join('\n')
const scanImg = deflateSync(Buffer.alloc(64, 0x80))
write(
  'scanned.pdf',
  buildPdf([
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    {
      num: 3,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>',
    },
    {
      num: 4,
      body: {
        dict: '<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ' + scanImg.length + ' >>',
        stream: scanImg,
      },
    },
    { num: 5, body: { dict: '<< /Length ' + scanContent.length + ' >>', stream: Buffer.from(scanContent, 'latin1') } },
  ]),
)

// broken.pdf: header valid + garbage determinist (LCG), fara obiecte: parserul trebuie esueze
let seed = 12345
const junk = []
for (let i = 0; i < 400; i++) {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  junk.push(String.fromCharCode(32 + (seed % 90))) // printabile, fara secvente periculoase
}
write('broken.pdf', '%PDF-1.7\n' + junk.join('') + '\n%%EOF\n')

// encrypted.pdf: structura valida dar cu /Encrypt in trailer: parserul aruncă clar
write(
  'encrypted.pdf',
  buildPdf([
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [] /Count 0 >>' },
    { num: 3, body: '<< /Filter /Standard /V 4 /R 3 /O (<) /U (>) /P -3904 /Length 128 >>' },
  ]).replace('trailer\n<< /Size 4 /Root 1 0 R >>', 'trailer\n<< /Size 4 /Root 1 0 R /Encrypt 3 0 R >>'),
)

// identity-h.pdf: font Type0 cu Identity-H si CMap ToUnicode (cazul pentru fallback pdftotext)
const toUnicode = [
  '/CIDInit /ProcSet findresource begin',
  '12 dict begin',
  'begincmap',
  '/CMapName /AAAAAA+Faux def',
  '/CMapType 2 def',
  '1 begincodespacerange',
  '<0000> <FFFF>',
  'endcodespacerange',
  '11 beginbfchar',
  '<0048> <0048>',
  '<0065> <0065>',
  '<006C> <006C>',
  '<006F> <006F>',
  '<0020> <0020>',
  '<0049> <0049>',
  '<0064> <0064>',
  '<006E> <006E>',
  '<0074> <0074>',
  '<0069> <0069>',
  '<0079> <0079>',
  'endbfchar',
  'endcmap',
  'CMapName currentdict /CMap defineresource pop',
  'end',
  'end',
].join('\n')
// "Hello Identity" codat CID-by-CID (2 octeti per caracter), ca hex string
const cidHex = '0048' + '0065' + '006C' + '006C' + '006F' + '0020' + '0049' + '0064' + '0065' + '006E' + '0074' + '0069' + '0074' + '0079'
const identityContent = `BT /F1 24 Tf 72 720 Td <${cidHex}> Tj ET`
write(
  'identity-h.pdf',
  buildPdf([
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    {
      num: 3,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>',
    },
    {
      num: 4,
      body: '<< /Type /Font /Subtype /Type0 /BaseFont /AAAAAA+Faux /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 6 0 R >>',
    },
    {
      num: 5,
      body: '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /AAAAAA+Faux /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 8 0 R /DW 1000 >>',
    },
    { num: 6, body: { dict: `<< /Length ${toUnicode.length} >>`, stream: Buffer.from(toUnicode, 'latin1') } },
    { num: 7, body: { dict: `<< /Length ${identityContent.length} >>`, stream: Buffer.from(identityContent, 'latin1') } },
    {
      num: 8,
      body: '<< /Type /FontDescriptor /FontName /AAAAAA+Faux /Flags 4 /FontBBox [-200 -300 1000 900] /ItalicAngle 0 /Ascent 750 /Descent -250 /CapHeight 700 /StemV 80 >>',
    },
  ]),
)

/* ---------------- builder ZIP (pentru docx/xlsx) ---------------- */

const DOS_TIME = (12 << 11) | (0 << 5) | 0 // 12:00:00
const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 14 // 2026-12-14, fix

export function buildZip(entries) {
  const local = []
  const central = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const comp = deflateRawSync(e.data)
    const crc = crc32(e.data)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0, 6) // flags
    lh.writeUInt16LE(8, 8) // method: deflate
    lh.writeUInt16LE(DOS_TIME, 10)
    lh.writeUInt16LE(DOS_DATE, 12)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(e.data.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)
    local.push(lh, nameBuf, comp)

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0, 8)
    ch.writeUInt16LE(8, 10)
    ch.writeUInt16LE(DOS_TIME, 12)
    ch.writeUInt16LE(DOS_DATE, 14)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(comp.length, 20)
    ch.writeUInt32LE(e.data.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE(offset, 42)
    central.push(ch, nameBuf)

    offset += 30 + nameBuf.length + comp.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, cd, eocd])
}

const xml = (s) => Buffer.from(s, 'utf8')

/* ---------------- sample.docx ---------------- */

const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">Hello DOCX</w:t></w:r><w:r><w:t>, multi-run</w:t></w:r></w:p><w:p><w:r><w:t>Amp &amp; lt; entity &lt;check&gt;</w:t></w:r></w:p><w:p><w:r><w:t>Third paragraph</w:t></w:r></w:p></w:body></w:document>`
write(
  'sample.docx',
  buildZip([
    {
      name: '[Content_Types].xml',
      data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    },
    {
      name: '_rels/.rels',
      data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`),
    },
    { name: 'word/document.xml', data: xml(documentXml) },
  ]),
)

/* ---------------- sample.xlsx ---------------- */

const sheet1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row><row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>3</v></c><c r="C2"><v>1.5</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>Banana</t></is></c><c r="B3"><f>SUM(B2:B2)</f><v>42</v></c><c r="C3"><f>C2*2</f><v>3</v></c></row><row r="4"><c r="C4"><v>9</v></c></row></sheetData></worksheet>`
const sheet2 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>4</v></c></row></sheetData></worksheet>`
write(
  'sample.xlsx',
  buildZip([
    {
      name: '[Content_Types].xml',
      data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`),
    },
    {
      name: '_rels/.rels',
      data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    },
    {
      name: 'xl/workbook.xml',
      data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>`),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`),
    },
    {
      name: 'xl/sharedStrings.xml',
      data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="5" uniqueCount="5"><si><t>Item</t></si><si><t>Qty</t></si><si><t>Price</t></si><si><t>Apple</t></si><si><t>note</t></si></sst>`),
    },
    { name: 'xl/worksheets/sheet1.xml', data: xml(sheet1) },
    { name: 'xl/worksheets/sheet2.xml', data: xml(sheet2) },
  ]),
)

/* ---------------- sample.csv ---------------- */

write(
  'sample.csv',
  'name,qty,note\n"Apple, red",3,"say ""hi"""\n"multi\nline",1,x\n',
)

if (isMain) {
  console.log(`Fixtures scrise in ${outDir}:`)
  for (const w of written) console.log(`  - ${w}`)
}

/* ---------------- row 52: small exported helpers ---------------- */

const pdfEsc = (t) => String(t).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')

/** A text PDF, one page per entry of `pages` (each an array of lines),
    Helvetica 11pt, 16pt leading, Flate-compressed content streams. */
export function textPdf(pages) {
  const objects = [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }, { num: 3, body: FONT_HELVETICA }]
  const kids = []
  let n = 4
  for (const lines of pages) {
    const content = ['BT', '/F1 11 Tf', '16 TL', '56 790 Td', ...lines.map((l) => `(${pdfEsc(l)}) Tj T*`), 'ET'].join('\n')
    const stream = deflateSync(Buffer.from(content, 'latin1'))
    objects.push({ num: n, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${n + 1} 0 R >>` })
    objects.push({ num: n + 1, body: { dict: `<< /Length ${stream.length} /Filter /FlateDecode >>`, stream } })
    kids.push(`${n} 0 R`)
    n += 2
  }
  objects.push({ num: 2, body: `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>` })
  return Buffer.from(buildPdf(objects), 'latin1')
}

/** A one-page PDF that only paints an image: no text layer (scanned-like). */
export function scannedPdf() {
  const content = ['q', '595 0 0 842 0 0 cm', '/Im0 Do', 'Q'].join('\n')
  const img = deflateSync(Buffer.alloc(64, 0x80))
  return Buffer.from(buildPdf([
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>' },
    { num: 4, body: { dict: `<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${img.length} >>`, stream: img } },
    { num: 5, body: { dict: `<< /Length ${content.length} >>`, stream: Buffer.from(content, 'latin1') } },
  ]), 'latin1')
}

const xmlEsc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** A .docx with one paragraph per string. */
export function docxFromParagraphs(paragraphs) {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${xmlEsc(p)}</w:t></w:r></w:p>`).join('')
  return buildZip([
    { name: '[Content_Types].xml', data: xml('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
    { name: '_rels/.rels', data: xml('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
    { name: 'word/document.xml', data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`) },
  ])
}

/** An .xlsx from [{ name, rows: [[cell, ...], ...] }]: strings inline, numbers as values. */
export function xlsxFromSheets(sheets) {
  const col = (i) => String.fromCharCode(65 + i)
  const sheetXml = (rows) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    rows.map((r, ri) => `<row r="${ri + 1}">` + r.map((c, ci) => {
      const ref = `${col(ci)}${ri + 1}`
      return typeof c === 'number' ? `<c r="${ref}"><v>${c}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(c)}</t></is></c>`
    }).join('') + '</row>').join('') + '</sheetData></worksheet>'
  const overrides = sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
  return buildZip([
    { name: '[Content_Types].xml', data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}</Types>`) },
    { name: '_rels/.rels', data: xml('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>') },
    { name: 'xl/workbook.xml', data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`) },
    { name: 'xl/_rels/workbook.xml.rels', data: xml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`) },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: xml(sheetXml(s.rows)) })),
  ])
}
