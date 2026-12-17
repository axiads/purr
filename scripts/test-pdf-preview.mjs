#!/usr/bin/env node
/**
 * Unit tests for row 77 (pdf-preview): the purr-pdf: URL shape (build and
 * parse, every escape form refused), the main window's sub-frame rule, the
 * file the protocol may serve (readPdfForView: inside the work folder,
 * never .purr, no ../, no absolute path, no symlink out, a real PDF only),
 * the Explorer read results (a PDF keeps its text toggle, DOCX/XLSX their
 * extracted text), 'Open in the default app' (DOCX/XLSX regular files of
 * the folder only) and the wiring (CSP frame-src narrowly extended, the
 * main window's webPreferences untouched, the scheme registered with
 * standard+secure only).
 *
 * The modules under test are pure (node builtins only); the fixtures are
 * generated PDFs/DOCX/XLSX (scripts/make-fixtures.mjs builders) in
 * temporary directories, removed at the end. The owner's real purr profile
 * is never touched; nothing reaches the network. Every refusal check has a
 * positive control. Zero external dependencies.
 * Run: node scripts/test-pdf-preview.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs, mkdirSync, writeFileSync, symlinkSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* let the original error propagate */
        }
      }
      throw e
    }
  },
})

const repo = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const { PDF_SCHEME, PDF_VIEWER_EXTENSION_ORIGIN, pdfViewUrl, parsePdfViewUrl, allowSubframeNavigation } = await import('../src/shared/pdfView.ts')
const explorer = await import('../src/main/domains/documents/internal/explorer.ts')
const { readExplorerFile, readPdfForView, resolveOpenDefault, PDF_VIEW_MAX_BYTES } = explorer
const { textPdf, docxFromParagraphs, xlsxFromSheets } = await import('./make-fixtures.mjs')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}`)
    console.log(`      ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n      ') : e}`)
  }
}

async function refused(p) {
  try {
    await p
  } catch {
    return true
  }
  return false
}

/* ---------------- fixtures ---------------- */

const root = await fs.mkdtemp(join(tmpdir(), 'purr-test-pdf-preview-'))
const wf = join(root, 'work')
const outside = join(root, 'outside')
mkdirSync(join(wf, 'docs'), { recursive: true })
mkdirSync(join(wf, '.purr'), { recursive: true })
mkdirSync(join(outside, 'sub'), { recursive: true })
const pdf = textPdf([['Row 77 viewer fixture', 'second line'], ['page two']])
writeFileSync(join(wf, 'report.pdf'), pdf)
writeFileSync(join(wf, 'docs', 'nested file.pdf'), pdf)
writeFileSync(join(wf, '.purr', 'internal.pdf'), pdf)
writeFileSync(join(wf, 'fake.pdf'), '<html><script>alert(1)</script></html>')
writeFileSync(join(wf, 'notes.txt'), '%PDF-1.4 not a pdf by name')
mkdirSync(join(wf, 'folder.pdf'))
writeFileSync(join(outside, 'secret.pdf'), pdf)
writeFileSync(join(outside, 'sub', 'deep.pdf'), pdf)
symlinkSync(join(outside, 'secret.pdf'), join(wf, 'link.pdf'))
symlinkSync(join(outside, 'sub'), join(wf, 'linkdir'))
writeFileSync(join(wf, 'letter.docx'), docxFromParagraphs(['Row 77 docx paragraph']))
writeFileSync(join(wf, 'sheet.xlsx'), xlsxFromSheets([{ name: 'S1', rows: [['Row 77 cell', 42]] }]))
writeFileSync(join(wf, 'run.sh'), '#!/bin/sh\necho hi\n')
writeFileSync(join(outside, 'away.docx'), docxFromParagraphs(['outside']))
symlinkSync(join(outside, 'away.docx'), join(wf, 'link.docx'))
// an encrypted-looking PDF the text parser refuses still opens in the viewer
writeFileSync(join(wf, 'locked.pdf'), Buffer.concat([Buffer.from(pdf).subarray(0, pdf.length - 6), Buffer.from('\n/Encrypt 9 0 R\n%%EOF\n')]))

/* ---------------- the URL shape ---------------- */

await check('pdfViewUrl/parsePdfViewUrl round-trip a nested rel with spaces and a case-sensitive session id', () => {
  const u = pdfViewUrl('Sess-AbC', 'docs/nested file.pdf')
  assert.equal(u, 'purr-pdf://work/Sess-AbC/docs/nested%20file.pdf')
  assert.deepEqual(parsePdfViewUrl(u), { sessionId: 'Sess-AbC', rel: 'docs/nested file.pdf' })
  // a project-view pseudo session id (':' inside) survives the trip
  assert.deepEqual(parsePdfViewUrl(pdfViewUrl('project:p1', 'a.pdf')), { sessionId: 'project:p1', rel: 'a.pdf' })
})

await check('pdfViewUrl refuses dot, empty and separator segments', () => {
  for (const rel of ['../x.pdf', 'a/../../x.pdf', './x.pdf', '/etc/x.pdf', 'a//b.pdf', 'a\\..\\b.pdf', '']) {
    assert.equal(pdfViewUrl('s1', rel), null, rel)
  }
  assert.equal(pdfViewUrl('', 'a.pdf'), null)
  assert.equal(pdfViewUrl('a/b', 'a.pdf'), null)
  assert.notEqual(pdfViewUrl('s1', 'a.pdf'), null, 'positive control')
})

await check('parsePdfViewUrl refuses every escape form (encoded dots and slashes, absolute, query, other host/scheme)', () => {
  const bad = [
    'purr-pdf://work/s1/%2e%2e/%2e%2e/etc/passwd.pdf', // normalised away -> 'etc' is then the session, see below
    'purr-pdf://work/s1/..%2F..%2Fsecret.pdf',
    'purr-pdf://work/s1/%2Fetc%2Fpasswd.pdf',
    'purr-pdf://work/s1/a%5C..%5Cb.pdf',
    'purr-pdf://work/s1//etc/passwd.pdf',
    'purr-pdf://work/s1/a.pdf?x=1',
    'purr-pdf://work/s1/a.pdf#p',
    'purr-pdf://other/s1/a.pdf',
    'purr-pdf://work/s1',
    'purr-pdf://work/s1/a%00.pdf',
    'file:///etc/passwd',
    'purr-artifact://work/s1/a.pdf',
    'not a url',
  ]
  for (const u of bad.slice(1)) assert.equal(parsePdfViewUrl(u), null, u)
  // the URL parser resolves dot segments (also %2e%2e) BEFORE main sees them:
  // what is left can only name another session id, which main then looks up
  // in its own persisted state (an unknown one is a 404)
  const first = parsePdfViewUrl(bad[0])
  assert.ok(first === null || first.sessionId !== 's1', JSON.stringify(first))
  assert.deepEqual(parsePdfViewUrl('purr-pdf://work/s1/a.pdf'), { sessionId: 's1', rel: 'a.pdf' }, 'positive control')
})

await check('allowSubframeNavigation: artifact and pdf frames, the viewer only under a purr-pdf: frame', () => {
  assert.equal(allowSubframeNavigation('purr-artifact://art-1/1', 'file:///app/index.html'), true)
  assert.equal(allowSubframeNavigation('purr-pdf://work/s1/a.pdf', 'file:///app/index.html'), true)
  assert.equal(allowSubframeNavigation(`${PDF_VIEWER_EXTENSION_ORIGIN}abc`, 'purr-pdf://work/s1/a.pdf'), true)
  // refusals
  assert.equal(allowSubframeNavigation(`${PDF_VIEWER_EXTENSION_ORIGIN}abc`, 'file:///app/index.html'), false)
  assert.equal(allowSubframeNavigation(`${PDF_VIEWER_EXTENSION_ORIGIN}abc`, 'purr-artifact://art-1/1'), false)
  assert.equal(allowSubframeNavigation(`${PDF_VIEWER_EXTENSION_ORIGIN}abc`, null), false)
  assert.equal(allowSubframeNavigation('purr-pdf://work/s1/a.pdf', 'purr-artifact://art-1/1'), false)
  assert.equal(allowSubframeNavigation('chrome-extension://otherextensionid/index.html', 'purr-pdf://work/s1/a.pdf'), false)
  assert.equal(allowSubframeNavigation('https://example.com/', 'purr-pdf://work/s1/a.pdf'), false)
  assert.equal(allowSubframeNavigation('file:///etc/passwd', 'file:///app/index.html'), false)
  assert.equal(PDF_SCHEME, 'purr-pdf')
})

/* ---------------- what the protocol may serve ---------------- */

await check('readPdfForView serves a generated PDF of the folder (top level and nested)', async () => {
  const a = await readPdfForView(wf, 'report.pdf')
  assert.equal(a.subarray(0, 5).toString('latin1'), '%PDF-')
  assert.equal(a.length, pdf.length)
  const b = await readPdfForView(wf, 'docs/nested file.pdf')
  assert.equal(b.length, pdf.length)
})

await check('readPdfForView refuses ../, absolute paths and symlinks out of the folder', async () => {
  assert.ok(await refused(readPdfForView(wf, '../outside/secret.pdf')), '../')
  assert.ok(await refused(readPdfForView(wf, 'docs/../../outside/secret.pdf')), 'nested ../')
  assert.ok(await refused(readPdfForView(wf, join(outside, 'secret.pdf'))), 'absolute outside')
  assert.ok(await refused(readPdfForView(wf, 'link.pdf')), 'symlinked file out of the folder')
  assert.ok(await refused(readPdfForView(wf, 'linkdir/deep.pdf')), 'file under a symlinked folder')
  // positive control: the same file through a legal rel is served
  assert.ok(!(await refused(readPdfForView(wf, 'report.pdf'))))
})

await check('readPdfForView refuses .purr, a non-PDF body, a non-.pdf name, a folder and a missing file', async () => {
  assert.ok(await refused(readPdfForView(wf, '.purr/internal.pdf')), '.purr')
  assert.ok(await refused(readPdfForView(wf, 'fake.pdf')), 'html body named .pdf')
  assert.ok(await refused(readPdfForView(wf, 'notes.txt')), 'not a .pdf name')
  assert.ok(await refused(readPdfForView(wf, 'folder.pdf')), 'folder')
  assert.ok(await refused(readPdfForView(wf, 'missing.pdf')), 'missing')
  assert.ok(await refused(readPdfForView(wf, '')), 'empty')
  assert.ok(PDF_VIEW_MAX_BYTES >= 50 * 1024 * 1024)
})

/* ---------------- the Explorer read results ---------------- */

await check('a PDF reads as kind pdf with its extracted text (the Text toggle)', async () => {
  const r = await readExplorerFile(wf, 'report.pdf')
  assert.equal(r.kind, 'pdf')
  assert.match(r.text, /Row 77 viewer fixture/)
})

await check('a PDF whose text cannot be read still opens (kind pdf, empty text, a note)', async () => {
  const r = await readExplorerFile(wf, 'locked.pdf')
  assert.equal(r.kind, 'pdf', JSON.stringify(r).slice(0, 160))
  assert.equal(r.text, '')
  assert.ok(typeof r.textNote === 'string' && r.textNote.length > 0)
})

await check('DOCX and XLSX read as kind document with their extracted text', async () => {
  const d = await readExplorerFile(wf, 'letter.docx')
  assert.equal(d.kind, 'document')
  assert.equal(d.format, 'docx')
  assert.match(d.text, /Row 77 docx paragraph/)
  const x = await readExplorerFile(wf, 'sheet.xlsx')
  assert.equal(x.kind, 'document')
  assert.equal(x.format, 'xlsx')
  assert.match(x.text, /Row 77 cell/)
})

/* ---------------- Open in the default app ---------------- */

await check('resolveOpenDefault accepts a DOCX/XLSX of the folder and nothing else', async () => {
  assert.equal(await resolveOpenDefault(wf, 'letter.docx'), join(wf, 'letter.docx'))
  assert.equal(await resolveOpenDefault(wf, 'sheet.xlsx'), join(wf, 'sheet.xlsx'))
  assert.ok(await refused(resolveOpenDefault(wf, 'run.sh')), 'a script')
  assert.ok(await refused(resolveOpenDefault(wf, 'report.pdf')), 'a pdf (not in the row)')
  assert.ok(await refused(resolveOpenDefault(wf, '../outside/away.docx')), '../')
  assert.ok(await refused(resolveOpenDefault(wf, join(outside, 'away.docx'))), 'absolute')
  assert.ok(await refused(resolveOpenDefault(wf, 'link.docx')), 'symlink out')
})

/* ---------------- wiring ---------------- */

const src = (p) => readFileSync(join(repo, p), 'utf8')

await check('wiring: the CSP adds exactly frame-src purr-pdf: next to purr-artifact:, nothing else changes', () => {
  const html = src('src/renderer/index.html')
  const m = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)
  assert.ok(m)
  assert.equal(m[1], "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws:; frame-src purr-artifact: purr-pdf:")
})

await check('wiring: the main window keeps sandbox and contextIsolation and gets no plugins/webSecurity change', () => {
  const idx = src('src/main/index.ts')
  const start = idx.indexOf('function createWindow')
  const prefs = idx.slice(idx.indexOf('webPreferences: {', start), idx.indexOf('},\n  })', start))
  assert.match(prefs, /sandbox: true/)
  assert.match(prefs, /contextIsolation: true/)
  assert.match(prefs, /nodeIntegration: false/)
  assert.doesNotMatch(prefs, /plugins|webSecurity|allowRunningInsecureContent|webviewTag/)
})

await check('wiring: purr-pdf is registered once, standard+secure only, and served GET-only', () => {
  const art = src('src/main/domains/documents/internal/artifacts.ts')
  const calls = art.match(/registerSchemesAsPrivileged\(/g) ?? []
  assert.equal(calls.length, 1)
  const call = /registerSchemesAsPrivileged\(\[[\s\S]*?\]\)/.exec(art)[0]
  assert.match(call, /\{ scheme: PDF_SCHEME, privileges: \{ standard: true, secure: true \} \}/)
  assert.doesNotMatch(call, /bypassCSP|supportFetchAPI|corsEnabled|stream:/)
  const proto = src('src/main/domains/documents/internal/pdfProtocol.ts')
  assert.match(proto, /method !== 'GET'/)
  assert.match(proto, /'X-Content-Type-Options': 'nosniff'/)
  assert.match(proto, /protocol\.handle\(PDF_SCHEME/)
  assert.doesNotMatch(proto, /writeFile|unlink|rename\(/)
})

await check('wiring: the viewer iframe carries no sandbox attribute and only main-built URLs', () => {
  const ed = src('src/renderer/src/explorerEditor.ts')
  // row 87 item 6 added htmlPreviewBody right after pdfFrame: its iframe IS
  // sandboxed (allow-scripts, the row's own requirement), so the slice that
  // pins "the PDF frame carries no sandbox" now ends at the HTML mode bar
  // instead of at openTabInDefaultApp; the PDF frame itself is unchanged
  const fn = ed.slice(ed.indexOf('function pdfFrame'), ed.indexOf('function htmlModeBar'))
  assert.match(fn, /frame\.src = tab\.viewUrl/)
  assert.doesNotMatch(fn, /setAttribute\('sandbox'|\.sandbox/)
  assert.match(src('src/main/domains/documents/internal/explorerIpc.ts'), /viewUrl: pdfViewUrl\(/)
})

await fs.rm(root, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
