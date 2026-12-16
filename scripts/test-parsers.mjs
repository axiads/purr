#!/usr/bin/env node
/**
 * Testele parserelor M2 (implementation design, secțiunea M2).
 * Importă direct modulele .ts din src/main/domains/documents/internal/parsers/ prin type stripping-ul
 * Node 24 + un hook de rezolvare care adăugă extensia .ts la specifierii
 * relativi fără extensie (stilul restului codului). Zero dependinte externe.
 *
 * Rulare: node scripts/make-fixtures.mjs && node scripts/test-parsers.mjs
 * Cazul negativ cerut de plan (pozitiv-control inverse): broken.pdf și
 * un fișier oarecare trebuie să EȘUEZE la parse, nu să treacă pe furiș.
 */
import { registerHooks } from 'node:module'
import { crc32 } from 'node:zlib'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'

// hook-ul trebuie înregistrat ÎNAINTE de orice import .ts (importurile statice
// sunt ridicate, deci modulele testate se importă dinamic, mai jos)
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* lasă eroarea originală să propagate */
        }
      }
      throw e
    }
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = join(here, '..', 'tests', 'fixtures')

// fixture-urile trebuie generate înainte: pornim generatorul ca parte a testului
execFileSync(process.execPath, [join(here, 'make-fixtures.mjs')], { stdio: 'pipe' })

const { readZip } = await import('../src/main/domains/documents/internal/parsers/zip.ts')
const { parseDocx } = await import('../src/main/domains/documents/internal/parsers/docx.ts')
const { parseXlsx } = await import('../src/main/domains/documents/internal/parsers/xlsx.ts')
const { parseCsv, detectCsvSeparator } = await import('../src/main/domains/documents/internal/parsers/csv.ts')
const { decodeText, readTextFile } = await import('../src/main/domains/documents/internal/parsers/text.ts')
const { parsePdf, detectComplexFonts, pdftotextAvailable, runPdftotext } = await import('../src/main/domains/documents/internal/parsers/pdf.ts')
const { chunkDocuments, estimateTokens, DEFAULT_RESERVE_TOKENS, SAFETY_MARGIN } = await import('../src/main/domains/documents/internal/parsers/chunker.ts')
const { imageMime, readImageFile } = await import('../src/main/domains/documents/internal/parsers/images.ts')

let passed = 0
let failed = 0
let skipped = 0
function check(name, fn) {
  try {
    const r = fn()
    if (r instanceof Promise) throw new Error('async check not supported here')
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}
function skip(name, why) {
  skipped++
  console.log(`SKIP  ${name}: ${why}`)
}
async function expectRejects(name, fn, msgPart) {
  try {
    await fn()
    failed++
    console.log(`FAIL  ${name}: nu aruncă eroare (ar fi trebuit să eșueze)`)
  } catch (e) {
    if (msgPart && !String(e.message).includes(msgPart)) {
      failed++
      console.log(`FAIL  ${name}: eroare greșită: ${e.message}`)
    } else {
      passed++
      console.log(`PASS  ${name} (${e.message.slice(0, 80)})`)
    }
  }
}

const fixture = (name) => readFileSync(join(fixtures, name))
const hasPdfMagic = (name) => {
  const b = fixture(name)
  assert.ok(b.length > 100, `${name} pare gol/prea mic`)
  assert.equal(b.subarray(0, 4).toString('latin1'), '%PDF', `${name} nu are header %PDF`)
}

console.log('== PDF ==')
hasPdfMagic('simple.pdf')
hasPdfMagic('scanned.pdf')
hasPdfMagic('broken.pdf')
hasPdfMagic('identity-h.pdf')
hasPdfMagic('encrypted.pdf')

await checkAsync('simple.pdf: 2 pagini, text nativ, nu scanat', async () => {
  const r = await parsePdf(fixture('simple.pdf'), join(fixtures, 'simple.pdf'))
  assert.equal(r.pages, 2)
  assert.equal(r.scanned, false)
  assert.equal(r.viaFallback, false)
  for (const marker of ['Hello PDF Worlds', 'Second line via TJ array', 'Apostrophe line', 'Hello Hex', 'Quote operator line']) {
    assert.ok(r.text.includes(marker), `lipsește markerul: ${marker}; text=${JSON.stringify(r.text.slice(0, 200))}`)
  }
})

await checkAsync('scanned.pdf: detectat ca scanat (fără OCR, trebuie spus)', async () => {
  const r = await parsePdf(fixture('scanned.pdf'), join(fixtures, 'scanned.pdf'))
  assert.equal(r.scanned, true)
  assert.equal(r.pages, 1)
  assert.equal(r.text, '')
})

await checkAsync('identity-h.pdf: fonturi complexe detectate (Identity-H/ToUnicode)', async () => {
  assert.equal(detectComplexFonts(fixture('identity-h.pdf')), true)
})

if (pdftotextAvailable()) {
  await checkAsync('identity-h.pdf: fallback pdftotext produce textul', async () => {
    const r = await parsePdf(fixture('identity-h.pdf'), join(fixtures, 'identity-h.pdf'))
    assert.equal(r.viaFallback, true)
    assert.equal(r.scanned, false)
    assert.ok(r.text.includes('Hello') && r.text.includes('Identity'), `text din pdftotext: ${JSON.stringify(r.text)}`)
  })
} else {
  skip('identity-h.pdf fallback', 'pdftotext nu e în PATH pe această mașină')
}

if (pdftotextAvailable()) {
  await checkAsync('pozitiv-control: pdftotext rulează pe simple.pdf', async () => {
    const out = await runPdftotext(join(fixtures, 'simple.pdf'))
    assert.ok(out.includes('Hello PDF Worlds'), `iesire pdftotext: ${JSON.stringify(out.slice(0, 120))}`)
  })
}

await expectRejects('CAZ NEGATIV: broken.pdf eșuează clar', () => parsePdf(fixture('broken.pdf'), join(fixtures, 'broken.pdf')), 'PDF')
await expectRejects('CAZ NEGATIV: text oarecare nu e PDF', () => parsePdf(Buffer.from('doar un text oarecare', 'utf8')))
await expectRejects('CAZ NEGATIV: encrypted.pdf eșuează clar', () => parsePdf(fixture('encrypted.pdf'), join(fixtures, 'encrypted.pdf')), 'encrypted')

console.log('== ZIP / DOCX / XLSX ==')
await checkAsync('zip.ts: sample.docx e un ZIP citibil', async () => {
  const zip = readZip(fixture('sample.docx'))
  assert.ok(zip.has('word/document.xml'))
  assert.ok(zip.has('[Content_Types].xml'))
})

await checkAsync('docx.ts: ruluri <w:t>, paragrafe pe </w:p>, entități', async () => {
  const { text } = parseDocx(fixture('sample.docx'))
  const lines = text.split('\n')
  assert.equal(lines.length, 3, `paragrafe: ${JSON.stringify(lines)}`)
  assert.equal(lines[0], 'Hello DOCX, multi-run')
  assert.equal(lines[1], 'Amp & lt; entity <check>')
  assert.equal(lines[2], 'Third paragraph')
})

await checkAsync('xlsx.ts: shared strings, formule cached, goluri, 2 foi', async () => {
  const r = parseXlsx(fixture('sample.xlsx'))
  assert.equal(r.sheets, 2)
  assert.deepEqual(r.rows, [
    ['Item', 'Qty', 'Price'],
    ['Apple', '3', '1.5'],
    ['Banana', '42', '3'],
    ['', '', '9'],
  ])
  assert.ok(r.text.includes('Banana | 42 | 3'))
})

await expectRejects('CAZ NEGATIV: docx corupt (trunchiat) eșuează', () => parseDocx(fixture('sample.docx').subarray(0, 40)))

await checkAsync('CAZ NEGATIV: zip valid fără word/document.xml eșuează clar', async () => {
  // ZIP minimal construit manual (method 0, stored), cu o intrare oarecare
  const name = Buffer.from('other.txt', 'utf8')
  const data = Buffer.from('content', 'utf8')
  const crc = crc32(data)
  const lh = Buffer.alloc(30)
  lh.writeUInt32LE(0x04034b50, 0)
  lh.writeUInt16LE(20, 4)
  lh.writeUInt16LE(0, 8) // method stored
  lh.writeUInt32LE(crc, 14)
  lh.writeUInt32LE(data.length, 18)
  lh.writeUInt32LE(data.length, 22)
  lh.writeUInt16LE(name.length, 26)
  const cd = Buffer.alloc(46)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(20, 4)
  cd.writeUInt16LE(20, 6)
  cd.writeUInt32LE(crc, 16)
  cd.writeUInt32LE(data.length, 20)
  cd.writeUInt32LE(data.length, 24)
  cd.writeUInt16LE(name.length, 28)
  cd.writeUInt32LE(0, 42)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  const cdSize = 46 + name.length
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(30 + name.length + data.length, 16)
  const zip = Buffer.concat([lh, name, data, cd, name, eocd])
  try {
    parseDocx(zip)
    failed++
    console.log('FAIL   zip fără word/document.xml: nu aruncă eroare')
  } catch (e) {
    if (!String(e.message).includes('word/document.xml')) {
      failed++
      console.log(`FAIL   zip fără word/document.xml: eroare greșită: ${e.message}`)
    } else {
      passed++
      console.log(`PASS   zip fără word/document.xml aruncă clar (${e.message.slice(0, 60)})`)
    }
  }
})

console.log('== CSV / TEXT ==')
await checkAsync('csv.ts: quoted fields, "" escapat, newline în citate', async () => {
  const rows = parseCsv(fixture('sample.csv').toString('utf8'))
  assert.deepEqual(rows, [
    ['name', 'qty', 'note'],
    ['Apple, red', '3', 'say "hi"'],
    ['multi\nline', '1', 'x'],
  ])
})

await checkAsync('csv.ts: detecție separator ; și tab', async () => {
  assert.equal(detectCsvSeparator('a;b;c\n1;2;3\n'), ';')
  assert.equal(detectCsvSeparator('a\tb\tc\n1\t2\t3\n'), '\t')
  assert.equal(detectCsvSeparator('a,b,c\n1,2,3\n'), ',')
  // citatele nu numără separatorul din ele
  assert.equal(detectCsvSeparator('"a,b";c\n"x,y";z\n'), ';')
})

await checkAsync('text.ts: BOM eliminat la decodare', async () => {
  assert.equal(decodeText(Buffer.from('\uFEFFsalut', 'utf8')), 'salut')
  const dir = mkdtempSync(join(tmpdir(), 'purr-m2-'))
  try {
    const small = join(dir, 'small.txt')
    writeFileSync(small, '\uFEFFda')
    assert.equal(await readTextFile(small), 'da')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('text.ts: peste plafonul de 2 MB aruncă clar', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'purr-m2-big-'))
  try {
    const big = join(dir, 'big.txt')
    writeFileSync(big, Buffer.alloc(2 * 1024 * 1024 + 10, 0x61))
    await expectRejects('text.ts: peste 2 MB', () => readTextFile(big), 'too large')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log('== CHUNKER ==')
await checkAsync('chunker.ts: estimare tokeni chars/divisor', async () => {
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('abcde', 4), 2)
})

await checkAsync('chunker.ts: buget = (contextLength - rezervă) * marjă; nu depășește', async () => {
  const budget = Math.floor((2048 - DEFAULT_RESERVE_TOKENS) * SAFETY_MARGIN) // 819 tokeni
  const big = 'x'.repeat((budget + 10) * 4) // depășește bugetul singur
  const r = chunkDocuments([{ name: 'huge.txt', text: big }], { contextLength: 2048 })
  assert.equal(r.parts.length, 0)
  assert.deepEqual(r.omitted, ['huge.txt'])
  // două bucăți care împreună depășesc bugetul (420+420 > 819): fără potriviri
  // în prompt, câștigă recența -> b.txt (index mai mare) e inclus, a.txt e omis
  const half = 'y'.repeat(420 * 4)
  const r2 = chunkDocuments([{ name: 'a.txt', text: half }, { name: 'b.txt', text: half }], { contextLength: 2048 })
  assert.equal(r2.parts.length, 1)
  assert.deepEqual(r2.omitted, ['a.txt'])
  // bucata inclusă e integrală (nu tăiată): textul ei apare complet în parts
  assert.ok(r2.parts[0].includes(half), 'bucata inclusă a fost tăiată')
  assert.ok(r2.parts[0].includes('b.txt'), 'ar fi trebuit inclusă bucata mai recentă')
})

await checkAsync('chunker.ts: ranking după nume din prompt, apoi recență', async () => {
  const r = chunkDocuments(
    [
      { name: 'notes.txt', text: 'n'.repeat(100) },
      { name: 'invoice.md', text: 'i'.repeat(100) },
    ],
    { prompt: 'summarize invoice.md please', contextLength: 8192 },
  )
  assert.equal(r.parts.length, 2)
  assert.ok(r.parts[0].includes('invoice.md'), `primul ar trebui invoice.md: ${r.parts[0].slice(0, 30)}`)
  // fără nicio potrivire în prompt: recenta (index mai mare) primește locul întâi
  const r2 = chunkDocuments(
    [
      { name: 'old.txt', text: 'o'.repeat(40) },
      { name: 'new.txt', text: 'nw'.repeat(40) },
    ],
    { prompt: 'anything', contextLength: 8192 },
  )
  assert.ok(r2.parts[0].includes('new.txt'), `recenta ar trebui prima: ${r2.parts[0].slice(0, 30)}`)
})

console.log('== IMAGES ==')
await checkAsync('images.ts: mime types; png citit la base64', async () => {
  assert.equal(imageMime('png'), 'image/png')
  assert.equal(imageMime('jpg'), 'image/jpeg')
  assert.equal(imageMime('jpeg'), 'image/jpeg')
  assert.equal(imageMime('gif'), null)
  const dir = mkdtempSync(join(tmpdir(), 'purr-m2-img-'))
  try {
    // un PNG minimal 1x1 (semnătura + IHDR + IDAT + IEND, fără validity de conținut)
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082',
      'hex',
    )
    const p = join(dir, 'pixel.png')
    writeFileSync(p, png)
    const r = await readImageFile(p)
    assert.ok(r.dataUrl.startsWith('data:image/png;base64,'))
    assert.equal(r.base64, png.toString('base64'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log('')
console.log(`RESULT: ${passed} passed, ${failed} failed, ${skipped} skipped`)
if (failed > 0) process.exit(1)
console.log('ALL_PARSER_TESTS_PASSED')
