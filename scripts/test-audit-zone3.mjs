#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Audit 55, zone 3 (storage: parsers, memory, state corruption): one
 * regression check per confirmed finding of
 * the row 55 storage audit, each written to fail on the code before the
 * fix.
 *
 * Everything runs on local fixtures built here (in-memory ZIP/PDF writers)
 * and on fresh mkdtemp directories; the owner's ~/.config/purr is never
 * touched. 'electron' is mapped to a stub whose app.getPath answers the
 * temp directory of the current case (the test-memory.mjs pattern).
 *
 * Zero dependencies. Run: node scripts/test-audit-zone3.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs, readFileSync, mkdtempSync, symlinkSync, lstatSync, statSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { deflateRawSync, deflateSync, crc32 } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'

const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => globalThis.__purrUserData ?? '/tmp/purr-stub-userdata' }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)(\?.*)?$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* the original error below */
        }
      }
      throw e
    }
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const P = '../src/main/domains/documents/internal/parsers/'

/* ---------------- fixture writers ---------------- */

/** Minimal ZIP writer. `declaredSize` lets an entry lie about its size (F2). */
function buildZip(entries) {
  const locals = []
  const cds = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name)
    const method = e.method ?? 8
    const comp = method === 8 ? deflateRawSync(e.data) : e.data
    const size = e.declaredSize ?? e.data.length
    const crc = crc32(e.data)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(size, 22)
    lh.writeUInt16LE(name.length, 26)
    locals.push(lh, name, comp)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(comp.length, 20)
    cd.writeUInt32LE(size, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt32LE(offset, 42)
    cds.push(cd, name)
    offset += 30 + name.length + comp.length
  }
  const cdBuf = Buffer.concat(cds)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cdBuf, eocd])
}

const docxWith = (xml) => buildZip([{ name: 'word/document.xml', data: Buffer.from(xml) }])

function xlsxWithSheet(sheetXml) {
  const wb = '<?xml version="1.0"?><workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>'
  const rels = '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
  return buildZip([
    { name: 'xl/workbook.xml', data: Buffer.from(wb) },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(rels) },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml) },
  ])
}
const oneCellSheet = (ref) => `<worksheet><sheetData><row><c r="${ref}"><v>5</v></c></row></sheetData></worksheet>`

/** Minimal 4-object PDF; `flate` compresses the content stream. */
function pdfWithStream(content, { flate = false, trailerExtra = '' } = {}) {
  const data = flate ? deflateSync(content) : content
  const parts = []
  parts.push(Buffer.from('%PDF-1.4\n'))
  parts.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'))
  parts.push(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'))
  parts.push(Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n'))
  parts.push(Buffer.from(`4 0 obj\n<< /Length ${data.length}${flate ? ' /Filter /FlateDecode' : ''} >>\nstream\n`))
  parts.push(data)
  parts.push(Buffer.from('\nendstream\nendobj\n'))
  parts.push(Buffer.from(`trailer\n<< /Root 1 0 R ${trailerExtra}>>\n%%EOF\n`))
  return Buffer.concat(parts)
}

/* ---------------- child mode: the F1 25-letter reference ---------------- */

if (process.argv[2] === '--child-xlsx25') {
  const { parseXlsx } = await import(P + 'xlsx.ts')
  try {
    parseXlsx(xlsxWithSheet(oneCellSheet('A'.repeat(25) + '1')))
    console.log('CHILD parsed')
  } catch (e) {
    console.log('CHILD refused: ' + e.message)
  }
  process.exit(0)
}

/* ---------------- runner ---------------- */

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

const { parseXlsx } = await import(P + 'xlsx.ts')
const { parseDocx } = await import(P + 'docx.ts')
const { parsePdf } = await import(P + 'pdf.ts')
const zipMod = await import(P + 'zip.ts')

/* ---------------- F1 XLSX column bound ---------------- */

await check('F1 a 4-letter column (past XFD) is refused, not padded', () => {
  assert.throws(() => parseXlsx(xlsxWithSheet(oneCellSheet('AAAA1'))), /beyond the last column XFD/)
})
await check('F1 a 25-letter column ends with a clean refusal under a 256 MB heap (no OOM)', () => {
  const r = spawnSync(process.execPath, ['--max-old-space-size=256', fileURLToPath(import.meta.url), '--child-xlsx25'], {
    encoding: 'utf8',
    timeout: 30000,
  })
  assert.equal(r.status, 0, `child exit ${r.status} signal ${r.signal}: ${(r.stderr || '').slice(-300)}`)
  assert.match(r.stdout, /CHILD refused: XLSX: cell reference .* beyond the last column XFD/)
})
await check('F1 positive control: the last column XFD still parses (16384 cells in the row)', () => {
  const r = parseXlsx(xlsxWithSheet(oneCellSheet('XFD1')))
  assert.equal(r.rows[0].length, 16384)
  assert.equal(r.rows[0][16383], '5')
})

/* ---------------- F2 office zip caps ---------------- */

await check('F2 a docx whose entry declares more than the office cap is refused before inflating', () => {
  const bomb = buildZip([{ name: 'word/document.xml', data: Buffer.from('<w:t>x</w:t></w:p>'), declaredSize: 201 * 1024 * 1024 }])
  assert.throws(() => parseDocx(bomb), /exceed the .*-byte limit/)
})
await check('F2 an xlsx over the cap is refused the same way', () => {
  const wb = '<workbook><sheets/></workbook>'
  const bomb = buildZip([
    { name: 'xl/workbook.xml', data: Buffer.from(wb) },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from('<x/>'), declaredSize: 250 * 1024 * 1024 },
  ])
  assert.throws(() => parseXlsx(bomb), /exceed the .*-byte limit/)
})
await check('F2 the caps are the ones exported for office documents; a normal docx still parses', () => {
  assert.equal(zipMod.OFFICE_ZIP_CAPS.maxTotalBytes, 200 * 1024 * 1024)
  assert.equal(parseDocx(docxWith('<w:document><w:p><w:t>hello</w:t></w:p></w:document>')).text, 'hello')
})

/* ---------------- F3 PDF inflate ceiling ---------------- */

await check('F3 a FlateDecode stream inflating past the per-stream ceiling is not decoded', async () => {
  const pdfMod = await import(P + 'pdf.ts')
  const plain = Buffer.alloc((pdfMod.PDF_MAX_INFLATE_STREAM ?? 32 * 1024 * 1024) + 1024 * 1024, 0x20)
  plain.write('(hi) Tj\n', 0)
  const pdf = pdfWithStream(plain, { flate: true })
  assert.ok(pdf.length < 200 * 1024, `fixture is small on disk (${pdf.length} bytes)`)
  // no path: the pdftotext fallback cannot run, the native verdict is final
  await assert.rejects(() => parsePdf(pdf), /could not decode any page content stream/)
})
await check('F3 positive control: a normal FlateDecode page still gives its text', async () => {
  const r = await parsePdf(pdfWithStream(Buffer.from('BT (hello pdf) Tj ET\n'), { flate: true }))
  assert.equal(r.text, 'hello pdf')
})

/* ---------------- F9 /Encrypt only from the trailer ---------------- */

await check('F9 a plain PDF whose text mentions /Encrypt is parsed, not refused', async () => {
  const r = await parsePdf(pdfWithStream(Buffer.from('BT (See the /Encrypt dictionary for details) Tj ET\n')))
  assert.match(r.text, /See the \/Encrypt dictionary/)
})
await check('F9 the same text inside a compressed stream is parsed too', async () => {
  const r = await parsePdf(pdfWithStream(Buffer.from('BT (/Encrypt 5 0 R) Tj ET\n'), { flate: true }))
  assert.match(r.text, /\/Encrypt 5 0 R/)
})
await check('F9 positive control: a trailer /Encrypt reference is still refused', async () => {
  await assert.rejects(
    () => parsePdf(pdfWithStream(Buffer.from('BT (x) Tj ET\n'), { trailerExtra: '/Encrypt 9 0 R ' })),
    /PDF is encrypted/,
  )
})

/* ---------------- F10 numeric entities ---------------- */

await check('F10 entities past U+10FFFF and huge decimals become U+FFFD, the docx parses', () => {
  const r = parseDocx(docxWith('<w:document><w:p><w:t>a&#x110000;b&#99999999999;c</w:t></w:p></w:document>'))
  assert.equal(r.text, 'a�b�c')
})
await check('F10 a lone surrogate entity becomes U+FFFD (no lone surrogate in the text)', () => {
  const r = parseDocx(docxWith('<w:document><w:p><w:t>&#xD800;</w:t></w:p></w:document>'))
  assert.equal(r.text, '�')
})
await check('F10 xlsx: an inline string with an out-of-range entity parses', () => {
  const sheet = '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>x&#x110000;</t></is></c></row></sheetData></worksheet>'
  assert.equal(parseXlsx(xlsxWithSheet(sheet)).rows[0][0], 'x�')
})
await check('F10 positive control: valid entities still decode (&#x41; &#233; &amp;)', () => {
  assert.equal(parseDocx(docxWith('<w:p><w:t>&#x41;&#233;&amp;lt;</w:t></w:p>')).text, 'Aé&lt;')
})

/* ---------------- F11 nested arrays ---------------- */

await check('F11 20000 nested [ in a content stream parse without a stack overflow', async () => {
  const depth = 20000
  const content = Buffer.from('BT ' + '['.repeat(depth) + '(deep)' + ']'.repeat(depth) + ' TJ ET\n')
  const r = await parsePdf(pdfWithStream(content, { flate: true }))
  assert.equal(r.text, 'deep')
})
await check('F11 positive control: a normal TJ array keeps its strings in order', async () => {
  const r = await parsePdf(pdfWithStream(Buffer.from('BT [(a) -20 (b) [(c)] (d)] TJ ET\n')))
  assert.equal(r.text, 'abcd')
})

/* ---------------- store.ts (F6, F7, F8, F14) ---------------- */

let storeSeq = 0
/** A fresh store.ts module instance (its own lastState / caches) on a fresh userData dir. */
async function freshStore() {
  const dir = mkdtempSync(join(tmpdir(), 'purr-audit3-store-'))
  globalThis.__purrUserData = dir
  const mod = await import(`../src/main/domains/memory/internal/store.ts?case=${++storeSeq}`)
  return { mod, dir, file: join(dir, 'purr-data.json') }
}
const sess = (id, extra = {}) => ({ id, title: id, files: [], messages: [], workFolder: null, created: 1, ...extra })
const v3 = (sessions, extra = {}) => ({ version: 3, theme: 'dark', selectedModel: null, currentId: sessions[0]?.id ?? null, sessions, migrations: ['v1-to-v2', 'v2-to-v3'], ...extra })

await check('F6 loadState drops malformed sessions and defaults missing fields (no renderer boot crash)', async () => {
  const { mod, file } = await freshStore()
  writeFileSync(file, JSON.stringify(v3([null, 7, { title: 'no id' }, { id: 's1', title: 't', created: 1 }, { id: 's2', messages: [null, { kind: 'run', status: 'running' }] }])))
  const st = await mod.loadState()
  assert.deepEqual(st.sessions.map((s) => s.id), ['s1', 's2'])
  const s1 = st.sessions[0]
  assert.deepEqual(s1.messages, [])
  assert.deepEqual(s1.files, [])
  // the renderer boot's exact expressions (main.ts) now run
  st.sessions.forEach((s) => s.messages.forEach((m) => m.steps.forEach(() => undefined)))
  assert.equal(st.sessions[1].messages.length, 1)
  assert.deepEqual(st.sessions[1].messages[0].steps, [])
})
await check('F6 positive control: a well-formed session passes through with every field', async () => {
  const { mod, file } = await freshStore()
  const s = sess('keep', { title: 'Kept', projectId: 'p1', summary: { text: 'x' }, messages: [{ role: 'user', kind: 'text', text: 'hi' }] })
  writeFileSync(file, JSON.stringify(v3([s])))
  const st = await mod.loadState()
  assert.deepEqual(st.sessions[0], s)
})

await check('F7 setSettings before the first loadState keeps the sessions of the file', async () => {
  const { mod, file } = await freshStore()
  writeFileSync(file, JSON.stringify(v3([sess('s1'), sess('s2')])))
  await mod.setSettings({ confirmDestructive: false })
  const disk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(disk.sessions.length, 2)
  assert.equal(disk.settings.confirmDestructive, false)
})
await check('F7 setProjects before the first loadState keeps the sessions and settings of the file', async () => {
  const { mod, file } = await freshStore()
  writeFileSync(file, JSON.stringify(v3([sess('s1'), sess('s2')], { settings: { maxSteps: 7 } })))
  await mod.setProjects([{ id: 'p1', name: 'P', rootFolder: '/tmp', createdAt: 1 }])
  const disk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(disk.sessions.length, 2)
  assert.equal(disk.settings.maxSteps, 7)
  assert.equal(disk.projects.length, 1)
})
await check('F7 main awaits the first loadState before creating the window', () => {
  const src = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
  const load = src.indexOf('await loadState()')
  const win = src.indexOf('createWindow()', src.indexOf('void app.whenReady()'))
  assert.ok(load > 0 && win > load, 'await loadState() precedes createWindow() in whenReady')
})

await check('F8 a loadState racing a store:save does not roll the base back; the next setSettings keeps the new session', async () => {
  const { mod, file } = await freshStore()
  writeFileSync(file, JSON.stringify(v3([sess('s1')])))
  await mod.loadState()
  const loading = mod.loadState() // started before the save lands
  await mod.saveState(v3([sess('s1'), sess('s2-NEW')]))
  const got = await loading
  assert.equal(got.sessions.length, 2, 'the racing read answers the newer state')
  await mod.setSettings({ maxSteps: 5 })
  const disk = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(disk.sessions.map((s) => s.id), ['s1', 's2-NEW'])
  assert.equal(disk.settings.maxSteps, 5)
})
await check('F8 the settings cache is not rolled back by a racing read either', async () => {
  const { mod, file } = await freshStore()
  writeFileSync(file, JSON.stringify(v3([sess('s1')], { settings: { maxSteps: 3 } })))
  await mod.loadState()
  const loading = mod.loadState()
  await mod.setSettings({ maxSteps: 9 })
  await loading
  assert.equal(mod.getSettings().maxSteps, 9)
})

await check('F14c a failed store write leaves no temp file behind (and the caller gets the error)', async () => {
  const { mod, dir, file } = await freshStore()
  writeFileSync(file, JSON.stringify(v3([sess('s1')])))
  await mod.loadState()
  rmSync(file)
  mkdirSync(file) // the rename onto a directory fails
  await assert.rejects(() => mod.saveState(v3([sess('s1')])))
  const leftovers = readdirSync(dir).filter((n) => n.includes('.tmp-'))
  assert.deepEqual(leftovers, [])
})
await check('F14b the store write goes through the fsync + rename helper', () => {
  const src = readFileSync(join(root, 'src/main/domains/memory/internal/store.ts'), 'utf8')
  assert.match(src, /writeFileAtomic\(file, body, 0o600\)/)
  const mem = readFileSync(join(root, 'src/main/domains/memory/internal/memory.ts'), 'utf8')
  assert.match(mem, /writeFileAtomic\(file_, body\)/)
  const helper = readFileSync(join(root, 'src/main/lib/atomicWrite.ts'), 'utf8')
  assert.match(helper, /await fh\.sync\(\)/)
})

/* ---------------- F14a user files ---------------- */

const atomic = await import('../src/main/lib/atomicWrite.ts').catch(() => ({}))
const filesMod = await import('../src/main/domains/documents/internal/files.ts').catch(() => ({}))

await check('F14a writeFileContent replaces the file by rename (a new inode, never truncated in place)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'purr-audit3-user-'))
  const f = join(dir, 'doc.txt')
  writeFileSync(f, 'old content')
  const before = statSync(f).ino
  await filesMod.writeFileContent(f, 'new content')
  assert.equal(readFileSync(f, 'utf8'), 'new content')
  assert.notEqual(statSync(f).ino, before, 'written through temp + rename')
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), [])
})
await check('F14a a symlinked user file keeps its link, the target gets the content, the mode is kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'purr-audit3-user-'))
  const target = join(dir, 'real.txt')
  const link = join(dir, 'link.txt')
  writeFileSync(target, 'a')
  await fs.chmod(target, 0o640)
  symlinkSync(target, link)
  await filesMod.writeFileContent(link, 'b')
  assert.ok(lstatSync(link).isSymbolicLink(), 'the link is still a link')
  assert.equal(readFileSync(target, 'utf8'), 'b')
  assert.equal(statSync(target).mode & 0o777, 0o640)
})
await check('F14a a hard-linked file is written in place (both names see the change)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'purr-audit3-user-'))
  const a = join(dir, 'a.txt')
  const b = join(dir, 'b.txt')
  writeFileSync(a, 'one')
  await fs.link(a, b)
  await atomic.writeUserFileAtomic(a, 'two')
  assert.equal(readFileSync(b, 'utf8'), 'two')
})
await check('F14a the editor save path uses the same helper', () => {
  const src = readFileSync(join(root, 'src/main/domains/documents/internal/explorer.ts'), 'utf8')
  assert.match(src, /await writeUserFileAtomic\(abs, content\)/)
  assert.doesNotMatch(src, /await fs\.writeFile\(abs, content/)
})

/* ---------------- F16 memory eviction ---------------- */

await check('F16 a duplicate id in memory.json does not make one eviction delete two facts', async () => {
  const memory = await import('../src/main/domains/memory/internal/memory.ts')
  const dir = mkdtempSync(join(tmpdir(), 'purr-audit3-mem-'))
  memory.initMemoryDir(dir)
  const fact = (id, text, updatedAt) => ({ id, fact: text, scope: 'global', source: 'explicit', updatedAt })
  const facts = [fact('mem-dup', 'old duplicate', 1000), fact('mem-dup', 'new duplicate', 90000)]
  for (let i = 0; i < 38; i++) facts.push(fact(`mem-u${i}`, `fact ${i}`, 100000 + i))
  writeFileSync(join(dir, 'memory.json'), JSON.stringify({ version: 1, facts }))
  await memory.addFact('brand new fact', 'global', 'explicit')
  const disk = JSON.parse(readFileSync(join(dir, 'memory.json'), 'utf8')).facts
  assert.equal(disk.length, 40, `kept ${disk.length}`)
  const dups = disk.filter((f) => f.id === 'mem-dup')
  assert.equal(dups.length, 1)
  assert.equal(dups[0].fact, 'new duplicate')
  assert.ok(disk.some((f) => f.fact === 'brand new fact'))
})
await check('F16 positive control: with unique ids the oldest fact is the one evicted', async () => {
  const memory = await import('../src/main/domains/memory/internal/memory.ts')
  const dir = mkdtempSync(join(tmpdir(), 'purr-audit3-mem-'))
  memory.initMemoryDir(dir)
  const facts = []
  for (let i = 0; i < 40; i++) facts.push({ id: `mem-${i}`, fact: `f${i}`, scope: 'global', source: 'explicit', updatedAt: 1000 + i })
  writeFileSync(join(dir, 'memory.json'), JSON.stringify({ version: 1, facts }))
  await memory.addFact('newest', 'global', 'explicit')
  const disk = JSON.parse(readFileSync(join(dir, 'memory.json'), 'utf8')).facts
  assert.equal(disk.length, 40)
  assert.ok(!disk.some((f) => f.id === 'mem-0'))
})

/* ---------------- F5 reload race (main side) ---------------- */

await check('F5 a run of a reloading page is detached BEFORE its stop, so the stop\'s done never reaches the dying page', async () => {
  const { SenderRuns } = await import('../src/main/domains/agent-runtime/internal/senderRuns.ts')
  const delivered = []
  const wc = Object.assign(new EventEmitter(), { id: 7 })
  const route = { detached: false }
  // the send closure of index.ts's agent:start, reduced to its routing rule
  const send = (ev) => { if (!route.detached) delivered.push(ev) }
  const stopped = []
  // stopAgentRun resolves the pending confirm false; the loop then emits done
  // synchronously here (the worst case: before the navigation commits)
  const runs = new SenderRuns((id) => { stopped.push(id); send({ kind: 'done', runId: id, summary: 'Stopped by user.' }) })
  runs.track(wc, 'run-1', route)
  send({ kind: 'confirm', runId: 'run-1' })
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  assert.deepEqual(stopped, ['run-1'], 'the run is stopped (no orphan waits on a confirm)')
  assert.equal(route.detached, true)
  assert.deepEqual(delivered.map((e) => e.kind), ['confirm'], 'the stop\'s done is not delivered')
})
await check('F5 positive controls: same-document and sub-frame navigations neither stop nor detach', async () => {
  const { SenderRuns } = await import('../src/main/domains/agent-runtime/internal/senderRuns.ts')
  const wc = Object.assign(new EventEmitter(), { id: 8 })
  const route = { detached: false }
  const stopped = []
  const runs = new SenderRuns((id) => stopped.push(id))
  runs.track(wc, 'run-2', route)
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
  assert.deepEqual(stopped, [])
  assert.equal(route.detached, false)
  wc.emit('destroyed')
  assert.deepEqual(stopped, ['run-2'])
})
await check('F5 index.ts routes every agent event through the run\'s route', () => {
  const src = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
  assert.match(src, /if \(!route\.detached && !wc\.isDestroyed\(\)\) wc\.send\('agent:event', agentEv\)/)
  assert.match(src, /senderRuns\.track\(wc, runId, route\)/)
})

/* ---------------- F4 single instance ---------------- */

await check('F4 main takes the single-instance lock and a second instance quits before whenReady work', () => {
  const src = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
  const lock = src.indexOf('app.requestSingleInstanceLock()')
  const ready = src.indexOf('if (singleInstance) void app.whenReady()')
  assert.ok(lock > 0 && ready > lock, 'the lock is taken before whenReady')
  assert.match(src, /if \(!singleInstance\) \{\s*app\.quit\(\)/)
  assert.match(src, /app\.on\('second-instance'/)
})

/* ---------------- renderer persist (F12, F13, F15) ---------------- */

const saves = []
let saveImpl = async (s) => { saves.push(s) }
const toasts = []
globalThis.window = { purr: { store: { save: (s) => saveImpl(s) } }, addEventListener: () => undefined }
globalThis.document = {
  createElement: () => ({ style: {}, remove() {} }),
  querySelector: () => ({ appendChild: (t) => toasts.push(t.innerHTML) }),
}
const persist = await import('../src/renderer/src/shell/persist.ts')
persist.setPersistBody(() => ({ version: 3, theme: 'dark', selectedModel: null, currentId: 'x', sessions: [{ id: 'x' }] }))

await check('F12 main holds the quit until the queued writes land (bounded)', () => {
  const src = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
  assert.match(src, /app\.on\('will-quit'/)
  assert.match(src, /pendingStoreWrites\(\), pendingMemoryWrites\(\)/)
  // row 79: the sequence lives in lib/quitSequence.ts
  const seq = readFileSync(join(root, 'src/main/lib/quitSequence.ts'), 'utf8')
  assert.match(seq, /holdQuit\(\[settledWrites\(\)\], caps\.writesCapMs[,)]/)
  // 0.1.4: the will-quit hold waits for the writes queued so far and then for
  // the ones queued while it waited (the exit after it ends the process)
  const settled = seq.slice(seq.indexOf('async function settledWrites(): Promise<void> {'))
  assert.match(settled.slice(0, 300), /await deps\.queuedWrites\(\)[\s\S]*setImmediate[\s\S]*await deps\.queuedWrites\(\)/)
})
await check('F15 a failed debounced save is reported (toast) and retried', async () => {
  saves.length = 0
  toasts.length = 0
  let fail = true
  saveImpl = async (s) => { saves.push(s); if (fail) throw new Error('ENOSPC') }
  const realSetTimeout = globalThis.setTimeout
  const timers = []
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length }
  try {
    persist.schedulePersist()
    const debounce = timers.find((t) => t.ms === 300)
    assert.ok(debounce, 'the 300 ms debounce was scheduled')
    debounce.fn()
    await new Promise((r) => realSetTimeout(r, 10))
    assert.equal(saves.length, 1)
    assert.equal(toasts.length, 1, 'the failure is shown')
    assert.match(toasts[0], /Could not save/)
    const retry = timers.find((t) => t.ms === persist.SAVE_RETRY_MS)
    assert.ok(retry, 'a retry is scheduled')
    fail = false
    retry.fn()
    await new Promise((r) => realSetTimeout(r, 10))
    assert.equal(saves.length, 2, 'the retry saved')
  } finally {
    globalThis.setTimeout = realSetTimeout
    saveImpl = async (s) => { saves.push(s) }
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
