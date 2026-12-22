#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Unit tests for row 40 (code-mode-and-doc-followups): the code-mode tree
 * tools (list_files recursion, read_file, search_code, edit_file/write_file
 * in code mode), the containment symlink rules, the parse cache, the doc
 * digests and the history line. tools.ts pulls in files.ts, which imports
 * electron at module level, so 'electron' is mapped to a stub (the pattern
 * of scripts/test-shell-edit.mjs / test-memory.mjs).
 *
 * Everything runs in temporary directories; the owner's real purr profile is
 * never touched. Every check has a positive control where an empty pass
 * would be possible. Zero external dependencies.
 * Run: node scripts/test-code-tools.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs, existsSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const scriptDir = fileURLToPath(new URL('.', import.meta.url))

/* electron stub: only for the tools.ts -> files.ts module-level import
   (dialog / BrowserWindow); the tests never call them. */
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => '/tmp/purr-stub-userdata' }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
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

const tools = await import('../src/main/domains/agent-runtime/internal/tools.ts')
const { executeTool, WRITE_FILE_MAX_BYTES, READ_FILE_MAX_BYTES } = tools
const { RunCheckpoint, undoRun } = await import('../src/main/domains/safety/internal/checkpoints.ts')
const codeTools = await import('../src/main/domains/documents/internal/codeTools.ts')
// row 42 part 3 + part 4: the permission decision and the Auto mode table
// are pure modules (perm.ts, shared/autoMode.ts); the electron stub above
// covers their transitive imports
const perm = await import('../src/main/domains/agent-runtime/internal/perm.ts')
const autoMode = await import('../src/shared/autoMode.ts')
const {
  LIST_DEPTH_DEFAULT, LIST_DEPTH_MAX, LIST_MAX_ENTRIES, READ_FILE_MAX_CHARS,
  SEARCH_FILE_MAX_BYTES, SEARCH_MAX_HITS, REGEX_BUDGET_MS, isBinaryBuffer,
} = codeTools
const digestMod = await import('../src/main/domains/documents/internal/parsers/digest.ts')
const { buildDocDigest, DOC_DIGEST_MAX_CHARS } = digestMod
const cacheMod = await import('../src/main/domains/documents/internal/parsers/parseCache.ts')
const { ParseCache, PARSE_CACHE_MAX_BYTES } = cacheMod
const historyMod = await import('../src/shared/history.ts')
const { buildHistory, sanitizeHistory, HISTORY_MAX_CHARS_PER_MESSAGE } = historyMod
const { TRUNCATION_MARKER } = await import('../src/shared/truncate.ts')
const prompts = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
// row 48 part 1: MODE_TOOLS and EDIT_FILE_SCHEMA_CODE are gone - the one
// tool list is ALL_TOOLS and the edit_file schema lives in the one prompt
const { ALL_TOOLS, systemPrompt } = prompts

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

/** A fresh temporary directory. */
async function freshDir(prefix) {
  return fs.mkdtemp(join(tmpdir(), prefix))
}
const ctxFor = (workFolder, mode, attachedFiles = []) => ({ workFolder, attachedFiles, mode })
const ctxCode = (workFolder, attachedFiles = []) => ctxFor(workFolder, 'code', attachedFiles)
const call = (name, args) => ({ id: 'c-' + name, name, args })

const MARKER = 'PURR40-MARKER-OLD'
const LAYOUT = `---
const title = '${MARKER}'
---
<html>
  <head><title>${MARKER}</title></head>
  <body><h1>${MARKER}</h1></body>
</html>
`

/**
 * The row-40 fixture tree (README.md row 40, checked-before-launch):
 *   src/layouts/Layout.astro   the .astro file with the marker (3 occurrences)
 *   src/index.ts               a second source file
 *   notes.md                   a text file outside src
 *   node_modules/x/index.js    carries the marker too: the walk must skip it
 *   .git/HEAD                  a dot-folder: the walk must skip it
 *   img.png                    a binary file (PNG magic + NUL bytes)
 *   weird.txt                  a .txt that holds a NUL byte (binary in disguise)
 *   link -> outsideDir         a symlinked folder pointing OUTSIDE the tree
 *   alias.md -> notes.md       a symlinked file inside the tree
 */
async function makeFixture(prefix = 'purr-code-') {
  const dir = await freshDir(prefix)
  const outside = await freshDir(prefix + 'out-')
  await fs.mkdir(join(dir, 'src', 'layouts'), { recursive: true })
  await fs.mkdir(join(dir, 'node_modules', 'x'), { recursive: true })
  await fs.mkdir(join(dir, '.git'), { recursive: true })
  await fs.writeFile(join(dir, 'src', 'layouts', 'Layout.astro'), LAYOUT, 'utf8')
  await fs.writeFile(join(dir, 'src', 'index.ts'), 'import { x } from "./layouts/Layout.astro"\nexport const y = 1\n', 'utf8')
  await fs.writeFile(join(dir, 'notes.md'), '# Notes\n\nNOTE-CONTENT-40 stays here.\n', 'utf8')
  await fs.writeFile(join(dir, 'node_modules', 'x', 'index.js'), `// ${MARKER} must never be listed or searched\nmodule.exports = {}\n`, 'utf8')
  await fs.writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  await fs.writeFile(join(dir, 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x13, 0x00]))
  await fs.writeFile(join(dir, 'weird.txt'), Buffer.from('hello\nworld\n\x00tail\n'))
  await fs.writeFile(join(outside, 'secret.txt'), 'OUTSIDE-SECRET-CONTENT\n', 'utf8')
  symlinkSync(outside, join(dir, 'link'), 'dir')
  symlinkSync(join(dir, 'notes.md'), join(dir, 'alias.md'), 'file')
  return { dir, outside }
}

async function rm(...dirs) {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
}

/* ================= list_files: the recursive walk (row 40) ================= */

await check('C1: list_files in code mode lists folders (name/) and recurses to depth 2; node_modules and .git stay out', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const r = await executeTool(call('list_files', {}), ctxCode(dir))
    assert.equal(r.ok, true, r.observation)
    assert.ok(r.observation.startsWith(`Tree of ${dir} (depth 2,`), r.observation)
    // folders are listed with a trailing slash, files with their rel path
    assert.ok(r.observation.includes('\nsrc/\n') || r.observation.includes(' src/\n'), `the src/ folder line is missing:\n${r.observation}`)
    assert.ok(r.observation.includes('src/layouts/Layout.astro'), `Layout.astro is missing at depth 2:\n${r.observation}`)
    assert.ok(r.observation.includes('src/index.ts'), 'src/index.ts is missing')
    assert.ok(r.observation.includes('notes.md'), 'notes.md is missing')
    // the skip list: node_modules and .git are never listed, their contents
    // never either (the marker inside node_modules must not show up)
    assert.ok(!r.observation.includes('node_modules'), `node_modules was listed:\n${r.observation}`)
    assert.ok(!r.observation.includes('.git'), `.git was listed:\n${r.observation}`)
    // the listing shows names, never file CONTENT: the marker inside the
    // node_modules copy must not leak into the observation
    assert.ok(!r.observation.includes(MARKER), `the listing leaked file content:\n${r.observation}`)
    // the symlinked folder is listed `name@`, never descended into
    assert.ok(r.observation.includes('link@'), `the symlink is not listed as link@:\n${r.observation}`)
    assert.ok(!r.observation.includes('secret.txt'), 'the symlinked folder was descended into')
    // positive control: the very same observation names a real folder line,
    // so the includes() checks above are not passing on an empty listing
    assert.ok(r.observation.split('\n').length > 3, 'the listing is too short to be real')
  } finally {
    await rm(dir, outside)
  }
})

await check('C2: list_files depth is tool-only: default 2, clamped 1-6, a bad depth fails the call', async () => {
  const { dir, outside } = await makeFixture()
  try {
    // depth 1: the root children and one level below, Layout.astro (depth 2)
    // is NOT listed yet
    const d1 = await executeTool(call('list_files', { depth: 1 }), ctxCode(dir))
    assert.equal(d1.ok, true, d1.observation)
    assert.ok(d1.observation.includes('(depth 1,'), d1.observation)
    assert.ok(!d1.observation.includes('Layout.astro'), `depth 1 listed Layout.astro:\n${d1.observation}`)
    assert.ok(d1.observation.includes('src/index.ts'), 'src/index.ts (depth 1) is missing')
    // depth 0 clamps to 1, depth 9 clamps to 6
    const d0 = await executeTool(call('list_files', { depth: 0 }), ctxCode(dir))
    assert.ok(d0.observation.includes('(depth 1,'), `depth 0 did not clamp to 1: ${d0.observation}`)
    const d9 = await executeTool(call('list_files', { depth: 9 }), ctxCode(dir))
    assert.ok(d9.observation.includes('(depth 6,'), `depth 9 did not clamp to 6: ${d9.observation}`)
    // a non-number depth fails the call (the error is the observation)
    const bad = await executeTool(call('list_files', { depth: 'deep' }), ctxCode(dir))
    assert.equal(bad.ok, false)
    assert.ok(bad.observation.includes('depth must be a number'), bad.observation)
    // positive control: the default listing is the depth-2 one
    const def = await executeTool(call('list_files', {}), ctxCode(dir))
    assert.ok(def.observation.includes('(depth 2,'), def.observation)
    assert.equal(LIST_DEPTH_DEFAULT, 2)
    assert.equal(LIST_DEPTH_MAX, 6)
  } finally {
    await rm(dir, outside)
  }
})

await check('C3: outside code mode the extension filter stays (folders still listed, .astro not, NUL .txt still is)', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const files = await executeTool(call('list_files', {}), ctxFor(dir, 'files'))
    assert.equal(files.ok, true, files.observation)
    // folders are listed in EVERY mode (row 40)
    assert.ok(files.observation.includes('src/'), `files mode lost the folder listing:\n${files.observation}`)
    // the old filter stays: .astro is not an allowed extension
    assert.ok(!files.observation.includes('Layout.astro'), `files mode listed Layout.astro:\n${files.observation}`)
    // .txt and .png ARE allowed extensions there, and the walk does not sniff
    // them in 'extensions' mode: weird.txt (NUL) is listed
    assert.ok(files.observation.includes('weird.txt'), `files mode lost weird.txt:\n${files.observation}`)
    assert.ok(files.observation.includes('img.png'), `files mode lost img.png:\n${files.observation}`)
    // positive control: the SAME fixture in code mode lists Layout.astro and
    // refuses the binary ones, so the filter above really runs
    const code = await executeTool(call('list_files', {}), ctxCode(dir))
    assert.ok(code.observation.includes('Layout.astro'), 'code mode lost Layout.astro')
    assert.ok(!code.observation.includes('weird.txt'), 'code mode listed the NUL .txt')
    // review row 48 (F1): the image/document types stay listed in code mode
    // (every run lists in code mode); the NUL .txt above is still refused
    assert.ok(code.observation.includes('img.png'), 'code mode lost the .png')
  } finally {
    await rm(dir, outside)
  }
})

await check('C4: list_files lists every non-binary file in code mode; the binary ones (ext or NUL) stay out', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const r = await executeTool(call('list_files', {}), ctxCode(dir))
    assert.equal(r.ok, true, r.observation)
    // review row 48 (F1): every run lists in code mode now, so the image and
    // document types (ALLOWED_EXTENSIONS) stay listed; R48-F1 pins that the
    // other binaries (.exe) still stay out
    assert.ok(r.observation.includes('img.png'), 'the unified listing lost the .png')
    assert.ok(!r.observation.includes('weird.txt'), 'code mode listed the NUL .txt')
    assert.ok(r.observation.includes('notes.md') && r.observation.includes('src/index.ts'), 'code mode lost a text file')
    // positive control: isBinaryBuffer finds the NUL in weird.txt's head and
    // the walk's filter is the one that refused it
    const weird = await fs.readFile(join(dir, 'weird.txt'))
    assert.equal(isBinaryBuffer(weird), true)
    const png = await fs.readFile(join(dir, 'img.png'))
    assert.equal(isBinaryBuffer(png), true)
    assert.equal(codeTools.isBinaryExt('a.PNG'), true, 'the extension check is case-insensitive')
  } finally {
    await rm(dir, outside)
  }
})

await check('C5: list_files caps at 400 entries with a [... N more] line', async () => {
  const dir = await freshDir('purr-code-cap-')
  try {
    await fs.mkdir(join(dir, 'many'))
    for (let i = 0; i < 405; i++) await fs.writeFile(join(dir, 'many', `f${String(i).padStart(4, '0')}.txt`), 'x\n')
    const r = await executeTool(call('list_files', {}), ctxCode(dir))
    assert.equal(r.ok, true, r.observation)
    // the walk met the 'many' folder itself plus 405 files = 406 entries,
    // 400 are shown, so the line counts 6 more
    assert.ok(r.observation.includes('[... 6 more]'), `the [... N more] line is missing:\n${r.observation.slice(-120)}`)
    assert.ok(r.observation.includes('many/f0000.txt'), 'the first entries are missing')
    assert.ok(!r.observation.includes('many/f0404.txt'), 'more than 400 entries survived')
    assert.equal(LIST_MAX_ENTRIES, 400)
    // positive control: one more file pushes the count to 7
    await fs.writeFile(join(dir, 'many', 'f0405.txt'), 'x\n')
    const r2 = await executeTool(call('list_files', {}), ctxCode(dir))
    assert.ok(r2.observation.includes('[... 7 more]'), r2.observation.slice(-120))
  } finally {
    await rm(dir)
  }
})

/* ================= read_file (row 40) ================= */

await check('C6: read_file returns numbered lines and honours startLine/endLine', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const r = await executeTool(call('read_file', { path: 'src/layouts/Layout.astro' }), ctxCode(dir))
    assert.equal(r.ok, true, r.observation)
    assert.ok(r.observation.includes('Content of Layout.astro (8 lines)'), r.observation)
    assert.ok(r.observation.includes('1: ---'), `line 1 is not numbered:\n${r.observation}`)
    assert.ok(r.observation.includes(`7: </html>`), `the last line is not numbered:\n${r.observation}`)
    assert.ok(r.observation.includes(MARKER), 'the marker is missing')
    // a range: lines 2-3 only
    const range = await executeTool(call('read_file', { path: 'src/layouts/Layout.astro', startLine: 2, endLine: 3 }), ctxCode(dir))
    assert.equal(range.ok, true, range.observation)
    assert.ok(range.observation.includes('2: const title'), `line 2 missing:\n${range.observation}`)
    assert.ok(range.observation.includes('3: ---'), `line 3 missing:\n${range.observation}`)
    assert.ok(!range.observation.includes('4: <html>'), `line 4 leaked into the range:\n${range.observation}`)
    // an endLine past the end stops at the last line
    const past = await executeTool(call('read_file', { path: 'src/layouts/Layout.astro', startLine: 7, endLine: 99 }), ctxCode(dir))
    assert.equal(past.ok, true, past.observation)
    assert.ok(past.observation.includes('7: </html>'), past.observation)
    assert.ok(!past.observation.includes('[... lines'), 'a complete range got the continuation hint')
    // positive control: an out-of-range startLine fails the call
    const bad = await executeTool(call('read_file', { path: 'src/layouts/Layout.astro', startLine: 99 }), ctxCode(dir))
    assert.equal(bad.ok, false)
    assert.ok(bad.observation.includes('past the end'), bad.observation)
    const inverted = await executeTool(call('read_file', { path: 'src/layouts/Layout.astro', startLine: 5, endLine: 2 }), ctxCode(dir))
    assert.equal(inverted.ok, false)
    assert.ok(inverted.observation.includes('before startLine'), inverted.observation)
  } finally {
    await rm(dir, outside)
  }
})

await check('C7: read_file refuses binary files (known extension OR a NUL byte) and non-UTF-8', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const png = await executeTool(call('read_file', { path: 'img.png' }), ctxCode(dir))
    assert.equal(png.ok, false)
    assert.ok(png.observation.includes('refuses binary'), png.observation)
    const nul = await executeTool(call('read_file', { path: 'weird.txt' }), ctxCode(dir))
    assert.equal(nul.ok, false)
    assert.ok(nul.observation.includes('refuses binary'), nul.observation)
    // positive control: the same folder's text file reads fine
    const ok = await executeTool(call('read_file', { path: 'notes.md' }), ctxCode(dir))
    assert.equal(ok.ok, true, ok.observation)
    // a directory is refused too
    const d = await executeTool(call('read_file', { path: 'src' }), ctxCode(dir))
    assert.equal(d.ok, false)
    assert.ok(d.observation.includes('Not a file'), d.observation)
  } finally {
    await rm(dir, outside)
  }
})

await check('C8: read_file cuts at 6000 chars with the continuation hint naming the hidden lines', async () => {
  const dir = await freshDir('purr-code-cap-')
  try {
    // 200 lines of ~100 chars: far over the cap
    const long = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(90)}`).join('\n')
    await fs.writeFile(join(dir, 'long.txt'), long, 'utf8')
    const r = await executeTool(call('read_file', { path: 'long.txt' }), ctxCode(dir))
    assert.equal(r.ok, true, r.observation)
    assert.ok(r.observation.includes('[... lines '), `the continuation hint is missing:\n${r.observation.slice(-200)}`)
    assert.ok(r.observation.includes('not shown ('), r.observation)
    assert.ok(r.observation.includes('use startLine/endLine]'), r.observation)
    assert.ok(r.observation.includes('line 0 '), 'the first line survived')
    assert.ok(!r.observation.includes('line 199 '), 'the cut went past the cap')
    assert.equal(READ_FILE_MAX_CHARS, 6000)
    assert.equal(READ_FILE_MAX_BYTES, 10 * 1024 * 1024)
    // positive control: a range under the cap carries NO hint
    const small = await executeTool(call('read_file', { path: 'long.txt', startLine: 1, endLine: 10 }), ctxCode(dir))
    assert.ok(!small.observation.includes('[... lines'), `a small range got the hint:\n${small.observation}`)
  } finally {
    await rm(dir)
  }
})

/* ================= search_code (row 40) ================= */

await check('C9: search_code finds the .astro string, skips node_modules and .git, case-insensitive', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const r = await executeTool(call('search_code', { query: MARKER }), ctxCode(dir))
    assert.equal(r.ok, true, r.observation)
    assert.ok(r.observation.includes('3 match(es)'), `expected 3 marker hits:\n${r.observation}`)
    assert.ok(r.observation.includes('src/layouts/Layout.astro:2:'), `the layout hit is missing:\n${r.observation}`)
    // node_modules carries the marker too, but the walk never lists it
    assert.ok(!r.observation.includes('node_modules'), `node_modules was searched:\n${r.observation}`)
    assert.ok(!r.observation.includes('.git/'), `.git was searched:\n${r.observation}`)
    // case-insensitive by default
    const ci = await executeTool(call('search_code', { query: 'purr40-marker-old' }), ctxCode(dir))
    assert.ok(ci.observation.includes('3 match(es)'), ci.observation)
    // positive control: a query that exists nowhere reports the scan count
    const none = await executeTool(call('search_code', { query: 'ZZZ-NOT-HERE-40' }), ctxCode(dir))
    assert.ok(none.observation.includes('No matches for "ZZZ-NOT-HERE-40" in'), none.observation)
  } finally {
    await rm(dir, outside)
  }
})

await check('C10: search_code honours the glob filter and the path scope (file and folder)', async () => {
  const { dir, outside } = await makeFixture()
  try {
    // glob: only .astro files
    const g = await executeTool(call('search_code', { query: MARKER, glob: '*.astro' }), ctxCode(dir))
    assert.ok(g.observation.includes('3 match(es)'), g.observation)
    assert.ok(g.observation.includes('src/layouts/Layout.astro'), g.observation)
    // glob on another extension: notes.md matches NOTE-CONTENT, index.ts does not
    const md = await executeTool(call('search_code', { query: 'NOTE-CONTENT', glob: '*.md' }), ctxCode(dir))
    assert.ok(md.observation.includes('notes.md:3:'), md.observation)
    assert.ok(!md.observation.includes('index.ts'), md.observation)
    // path scope: a single file, its hits carry the basename
    const one = await executeTool(call('search_code', { query: MARKER, path: 'src/layouts/Layout.astro' }), ctxCode(dir))
    assert.ok(one.observation.includes('Layout.astro:2:'), `the single-file hit lost its basename:\n${one.observation}`)
    assert.ok(!one.observation.includes('src/layouts/Layout.astro:'), 'the scope was the folder, not the file')
    // path scope: a folder recurses; the hits carry the path relative to the
    // search root
    const fold = await executeTool(call('search_code', { query: MARKER, path: 'src' }), ctxCode(dir))
    assert.ok(fold.observation.includes('layouts/Layout.astro:2:'), fold.observation)
    // positive control: the same query WITHOUT the glob finds the same 3
    // hits (the glob filter narrows, it does not change the matches), and a
    // glob that matches nothing reports no matches
    const all = await executeTool(call('search_code', { query: MARKER }), ctxCode(dir))
    assert.ok(all.observation.includes('3 match(es)'), all.observation)
    const noMatch = await executeTool(call('search_code', { query: MARKER, glob: '*.rs' }), ctxCode(dir))
    assert.ok(noMatch.observation.includes('No matches'), noMatch.observation)
  } finally {
    await rm(dir, outside)
  }
})

await check('C9b (review row 40): search_code searches past the 400 entries list_files shows', async () => {
  const dir = await freshDir('purr-code-many-')
  try {
    await fs.mkdir(join(dir, 'src', 'a'), { recursive: true })
    for (let i = 0; i < 500; i++) {
      await fs.writeFile(join(dir, 'src', 'a', `f${String(i).padStart(4, '0')}.ts`), `const x = ${i}\n`, 'utf8')
    }
    // sorted after src/a/*: the 502nd entry of the walk
    await fs.writeFile(join(dir, 'src', 'zz.ts'), 'NEEDLE_PAST_THE_CAP\n', 'utf8')
    const sub = await executeTool(call('search_code', { query: 'needle_past_the_cap' }), ctxCode(dir))
    assert.ok(sub.observation.includes('src/zz.ts:1: NEEDLE_PAST_THE_CAP'), sub.observation)
    const re = await executeTool(call('search_code', { query: 'NEEDLE_PAST_THE_C.P', regex: true }), ctxCode(dir))
    assert.ok(re.observation.includes('src/zz.ts:1: NEEDLE_PAST_THE_CAP'), re.observation)
    // positive control: list_files still shows at most 400 entries and
    // does not reach the file the search found
    const ls = await executeTool(call('list_files', { depth: 3 }), ctxCode(dir))
    assert.ok(/\[\.\.\. \d+ more\]/.test(ls.observation), ls.observation.slice(-200))
    assert.ok(!ls.observation.includes('src/zz.ts'), 'list_files listed past its cap')
  } finally {
    await rm(dir)
  }
})

await check('C11: search_code regex mode: the catastrophic pattern is cut by the 200 ms budget, the run goes on', async () => {
  const dir = await freshDir('purr-code-regex-')
  try {
    await fs.mkdir(join(dir, 'regexcase'))
    // the catastrophic pattern (a+)+$ on a long aaa...b line: backtracking
    // explosion; the worker must be terminated by main over the budget
    await fs.writeFile(join(dir, 'regexcase', 'slow.txt'), 'a'.repeat(30_000) + 'b\n', 'utf8')
    await fs.writeFile(join(dir, 'regexcase', 'fast.txt'), 'aaaa\nnothing here\n', 'utf8')
    const t0 = Date.now()
    const r = await executeTool(
      call('search_code', { query: '(a+)+$', regex: true, path: 'regexcase' }),
      ctxCode(dir),
    )
    const elapsed = Date.now() - t0
    assert.equal(r.ok, true, r.observation)
    // the over-budget file is reported as skipped and the search went on
    // (the skipped line carries the path relative to the search root)
    assert.ok(r.observation.includes('[regex too slow in slow.txt, skipped]'), `the skipped-file line is missing:\n${r.observation}`)
    // the other file's hit survived
    assert.ok(r.observation.includes('fast.txt:1: aaaa'), `the fast file's hit is missing:\n${r.observation}`)
    assert.ok(elapsed < 10_000, `the regex search took ${elapsed} ms`)
    assert.equal(REGEX_BUDGET_MS, 200)
    // an invalid regex fails the whole search (the worker reports the error)
    const bad = await executeTool(
      call('search_code', { query: '(unclosed', regex: true, path: 'regexcase' }),
      ctxCode(dir),
    )
    assert.equal(bad.ok, false)
    assert.ok(bad.observation.startsWith('TOOL ERROR:'), bad.observation)
    // positive control: a plain regex hit works within the budget
    const ok = await executeTool(
      call('search_code', { query: 'a{3}', regex: true, path: 'regexcase' }),
      ctxCode(dir),
    )
    assert.equal(ok.ok, true, ok.observation)
    assert.ok(ok.observation.includes('fast.txt:1: aaaa'), ok.observation)
  } finally {
    await rm(dir)
  }
})

await check('C11b (review row 40): a regex search reuses its worker - 500 files well under the 30 s call timeout', async () => {
  const dir = await freshDir('purr-code-regex-many-')
  try {
    await fs.mkdir(join(dir, 'src'), { recursive: true })
    for (let i = 0; i < 500; i++) {
      await fs.writeFile(join(dir, 'src', `f${String(i).padStart(4, '0')}.ts`), `export const v${i} = ${i}\n`, 'utf8')
    }
    // a slow file in the middle: cut, then the search goes on in a fresh worker
    await fs.writeFile(join(dir, 'src', 'f0250x.ts'), 'a'.repeat(30_000) + 'b\n', 'utf8')
    const t0 = Date.now()
    const r = await executeTool(call('search_code', { query: '(a+)+$|v499 =', regex: true }), ctxCode(dir))
    const elapsed = Date.now() - t0
    assert.equal(r.ok, true, r.observation)
    assert.ok(r.observation.includes('[regex too slow in src/f0250x.ts, skipped]'), r.observation)
    assert.ok(r.observation.includes('src/f0499.ts:1: export const v499 = 499'), r.observation)
    // one worker per file cost ~20 ms each (~10 s here); a reused worker
    // stays far below it
    assert.ok(elapsed < 4000, `the 500-file regex search took ${elapsed} ms`)
  } finally {
    await rm(dir)
  }
})

await check('C12: search_code cuts at 80 hits and skips binary files', async () => {
  const dir = await freshDir('purr-code-hits-')
  try {
    // 100 matching lines: the hits stop at SEARCH_MAX_HITS with the cut line
    const many = Array.from({ length: 100 }, (_, i) => `NEEDLE line ${i}`).join('\n')
    await fs.writeFile(join(dir, 'bulk.txt'), many, 'utf8')
    await fs.writeFile(join(dir, 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]))
    const r = await executeTool(call('search_code', { query: 'NEEDLE' }), ctxCode(dir))
    assert.equal(r.ok, true, r.observation)
    assert.ok(r.observation.includes('[... cut at 80 hits]'), `the cut line is missing:\n${r.observation.slice(-120)}`)
    const hitLines = r.observation.split('\n').filter((l) => /^bulk\.txt:\d+:/.test(l))
    assert.equal(hitLines.length, SEARCH_MAX_HITS, `expected 80 hits, got ${hitLines.length}`)
    assert.ok(!r.observation.includes('img.png'), 'the binary file was searched')
    assert.equal(SEARCH_MAX_HITS, 80)
    assert.equal(SEARCH_FILE_MAX_BYTES, 2 * 1024 * 1024)
    // positive control: a query with fewer hits reports its exact count
    const few = await executeTool(call('search_code', { query: 'NEEDLE line 3' }), ctxCode(dir))
    assert.ok(few.observation.includes('1 match(es)'), few.observation)
  } finally {
    await rm(dir)
  }
})

/* ================= containment: symlinks in code mode (row 40) ================= */

await check('sensitive names: search_code, search_in_documents, write_report, rename_file and export_document refuse them', async () => {
  const dir = await freshDir('purr-sensitive-')
  try {
    await fs.writeFile(join(dir, '.env'), 'SECRET_TOKEN=SECRET-MARKER\n', 'utf8')
    await fs.writeFile(join(dir, 'id_rsa'), 'PRIVATE SECRET-MARKER\n', 'utf8')
    await fs.writeFile(join(dir, 'server.pem'), 'SECRET-MARKER\n', 'utf8')
    await fs.writeFile(join(dir, 'credentials.txt'), 'SECRET-MARKER in credentials\n', 'utf8')
    await fs.writeFile(join(dir, 'notes.txt'), 'SECRET-MARKER in notes\n', 'utf8')
    await fs.mkdir(join(dir, 'sub'), { recursive: true })
    await fs.writeFile(join(dir, 'sub', '.env.local'), 'SECRET-MARKER nested\n', 'utf8')
    const sc = await executeTool(call('search_code', { query: 'SECRET-MARKER' }), ctxCode(dir))
    assert.equal(sc.ok, true, sc.observation)
    assert.ok(sc.observation.includes('notes.txt'), `the ordinary file was not searched:\n${sc.observation}`)
    for (const banned of ['.env', 'id_rsa', 'server.pem', 'credentials.txt', '.env.local']) {
      assert.ok(!sc.observation.includes(banned), `search_code leaked ${banned}:\n${sc.observation}`)
    }
    const sd = await executeTool(call('search_in_documents', { query: 'SECRET-MARKER' }), ctxCode(dir))
    assert.equal(sd.ok, true, sd.observation)
    assert.ok(sd.observation.includes('notes.txt'), `search_in_documents missed notes.txt:\n${sd.observation}`)
    assert.ok(!sd.observation.includes('credentials.txt'), `search_in_documents leaked credentials.txt:\n${sd.observation}`)
    for (const p of ['credentials.md', 'credentials.txt', '.env.txt']) {
      const wr = await executeTool(call('write_report', { path: p, content: '# hi\n' }), ctxCode(dir))
      assert.equal(wr.ok, false, `${p} was written:\n${wr.observation}`)
      assert.ok(wr.observation.includes('sensitive file'), wr.observation)
      // credentials.txt was pre-created as a search fixture: its content must
      // be untouched; the other two must not have been created at all
      if (p === 'credentials.txt') assert.equal(readFileSync(join(dir, p), 'utf8'), 'SECRET-MARKER in credentials\n', 'write_report overwrote credentials.txt')
      else assert.equal(existsSync(join(dir, p)), false, `${p} exists after the refusal`)
    }
    const okWr = await executeTool(call('write_report', { path: 'report.md', content: '# ok\n' }), ctxCode(dir))
    assert.equal(okWr.ok, true, okWr.observation)
    const src = join(dir, 'plain.txt')
    await fs.writeFile(src, 'plain\n', 'utf8')
    for (const newName of ['.env', 'id_rsa', 'credentials.md']) {
      const rn = await executeTool(call('rename_file', { path: 'plain.txt', newName }), ctxCode(dir))
      assert.equal(rn.ok, false, `renamed to ${newName}:\n${rn.observation}`)
      assert.ok(rn.observation.includes('sensitive file'), rn.observation)
      assert.equal(existsSync(src), true, 'the source was renamed away')
    }
    const okRn = await executeTool(call('rename_file', { path: 'plain.txt', newName: 'renamed.txt' }), ctxCode(dir))
    assert.equal(okRn.ok, true, okRn.observation)
    const ex = await executeTool(call('export_document', { format: 'md', source: 'markdown', content: '# hi\n', fileName: 'credentials' }), ctxCode(dir))
    assert.equal(ex.ok, false, `export_document wrote credentials.md:\n${ex.observation}`)
    assert.ok(ex.observation.includes('sensitive file'), ex.observation)
    assert.equal(existsSync(join(dir, 'credentials.md')), false)
  } finally {
    await rm(dir)
  }
})

await check('C13: in code mode a path crossing a symlink is refused by read_file, edit_file, write_file and search_code {path}', async () => {
  const { dir, outside } = await makeFixture()
  try {
    // read_file through the symlinked folder
    const rd = await executeTool(call('read_file', { path: 'link/secret.txt' }), ctxCode(dir))
    assert.equal(rd.ok, false)
    assert.ok(rd.observation.includes('crosses a symlink'), rd.observation)
    // edit_file through it
    const ed = await executeTool(call('edit_file', { path: 'link/secret.txt', oldText: 'SECRET', newText: 'X' }), ctxCode(dir))
    assert.equal(ed.ok, false)
    assert.ok(ed.observation.includes('crosses a symlink'), ed.observation)
    // write_file through it: nothing is written outside
    const wf = await executeTool(call('write_file', { path: 'link/injected.txt', content: 'pwned\n' }), ctxCode(dir))
    assert.equal(wf.ok, false)
    assert.ok(wf.observation.includes('crosses a symlink'), wf.observation)
    assert.equal(existsSync(join(outside, 'injected.txt')), false, 'a file was written through the symlink')
    // search_code scoped at the symlink itself
    const sc = await executeTool(call('search_code', { query: 'SECRET', path: 'link' }), ctxCode(dir))
    assert.equal(sc.ok, false)
    assert.ok(sc.observation.includes('crosses a symlink'), sc.observation)
    // a symlinked FILE inside the tree is refused too (its segment is a symlink)
    const al = await executeTool(call('read_file', { path: 'alias.md' }), ctxCode(dir))
    assert.equal(al.ok, false)
    assert.ok(al.observation.includes('crosses a symlink'), al.observation)
    // positive control: the very same paths WITHOUT code mode keep today's
    // behaviour (the rule is code-mode only), and a real file reads fine
    const filesMode = await executeTool(call('read_file', { path: 'alias.md' }), ctxFor(dir, 'files'))
    assert.equal(filesMode.ok, true, `files mode broke the symlinked-file read: ${filesMode.observation}`)
    const real = await executeTool(call('read_file', { path: 'notes.md' }), ctxCode(dir))
    assert.equal(real.ok, true, real.observation)
    // and the symlinked folder is never searched from the work folder root
    const search = await executeTool(call('search_code', { query: 'OUTSIDE-SECRET' }), ctxCode(dir))
    assert.ok(search.observation.includes('No matches'), `the symlinked folder was searched:\n${search.observation}`)
  } finally {
    await rm(dir, outside)
  }
})

await check('C13b (review row 40): search_code {path} accepts a folder whose subtree holds a symlink or more than 2000 entries', async () => {
  const dir = await freshDir('purr-code-scope-')
  try {
    // a package folder with node_modules/.bin symlinks (every npm install)
    await fs.mkdir(join(dir, 'pkg', 'node_modules', '.bin'), { recursive: true })
    await fs.writeFile(join(dir, 'pkg', 'index.ts'), 'SCOPE_NEEDLE\n', 'utf8')
    symlinkSync('../x/cli.js', join(dir, 'pkg', 'node_modules', '.bin', 'cli'))
    const pkg = await executeTool(call('search_code', { query: 'SCOPE_NEEDLE', path: 'pkg' }), ctxCode(dir))
    assert.equal(pkg.ok, true, pkg.observation)
    assert.ok(pkg.observation.includes('index.ts:1: SCOPE_NEEDLE'), pkg.observation)
    // a folder over the 2000-entry walk of the skills rule
    await fs.mkdir(join(dir, 'big'))
    for (let i = 0; i < 2100; i++) await fs.writeFile(join(dir, 'big', `f${i}.txt`), 'x\n', 'utf8')
    await fs.writeFile(join(dir, 'big', 'needle.txt'), 'BIG_NEEDLE\n', 'utf8')
    const big = await executeTool(call('search_code', { query: 'BIG_NEEDLE', path: 'big' }), ctxCode(dir))
    assert.equal(big.ok, true, big.observation)
    assert.ok(big.observation.includes('needle.txt:1: BIG_NEEDLE'), big.observation)
    // positive control: a scope whose own segment is a symlink stays refused
    symlinkSync(join(dir, 'pkg'), join(dir, 'pkglink'))
    const via = await executeTool(call('search_code', { query: 'SCOPE_NEEDLE', path: 'pkglink' }), ctxCode(dir))
    assert.equal(via.ok, false, via.observation)
    assert.ok(via.observation.includes('crosses a symlink'), via.observation)
  } finally {
    await rm(dir)
  }
})

await check('C13c (review row 40): list_files {dir} through a symlinked folder is refused in code mode', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const r = await executeTool(call('list_files', { dir: 'link' }), ctxCode(dir))
    assert.equal(r.ok, false, r.observation)
    assert.ok(r.observation.includes('crosses a symlink'), r.observation)
    assert.ok(!r.observation.includes('secret'), 'the outside folder was listed')
    // positive control: a real subfolder lists fine
    const ok = await executeTool(call('list_files', { dir: 'src' }), ctxCode(dir))
    assert.equal(ok.ok, true, ok.observation)
    assert.ok(ok.observation.includes('layouts/'), ok.observation)
  } finally {
    await rm(dir, outside)
  }
})

await check('C14: .purr/ stays refused for every row-40 tool (resolveContainedPath)', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const paths = [
      ['read_file', { path: '.purr/undo/manifest.json' }],
      ['edit_file', { path: '.purr/x.txt', oldText: 'a', newText: 'b' }],
      ['write_file', { path: '.purr/x.txt', content: 'x' }],
    ]
    for (const [name, args] of paths) {
      const r = await executeTool(call(name, args), ctxCode(dir))
      assert.equal(r.ok, false, `${name} accepted a .purr path`)
      assert.ok(/purr internal folder/i.test(r.observation), `${name}: ${r.observation}`)
    }
    assert.equal(existsSync(join(dir, '.purr')), false, 'a refused call still created .purr/')
    // positive control: a normal file inside the work folder is accepted
    const ok = await executeTool(call('read_file', { path: 'notes.md' }), ctxCode(dir))
    assert.equal(ok.ok, true, ok.observation)
  } finally {
    await rm(dir, outside)
  }
})

/* ================= edit_file / write_file in code mode (row 40) ================= */

await check('C15: edit_file on a .astro file works in code mode, is refused in the other modes', async () => {
  const { dir, outside } = await makeFixture()
  try {
    // code mode: any text file, the .astro edit applies
    const ok = await executeTool(
      call('edit_file', { path: 'src/layouts/Layout.astro', oldText: `<title>${MARKER}</title>`, newText: '<title>PURR40-MARKER-NEW</title>' }),
      ctxCode(dir),
    )
    assert.equal(ok.ok, true, ok.observation)
    const after = await fs.readFile(join(dir, 'src', 'layouts', 'Layout.astro'), 'utf8')
    assert.ok(after.includes('<title>PURR40-MARKER-NEW</title>'), 'the edit did not apply')
    assert.ok(!after.includes(`<title>${MARKER}</title>`), 'the old title survived')
    // files mode: the row-05 extension filter stays, .astro is refused
    const files = await executeTool(
      call('edit_file', { path: 'src/layouts/Layout.astro', oldText: 'x', newText: 'y' }),
      ctxFor(dir, 'files'),
    )
    assert.equal(files.ok, false)
    assert.ok(files.observation.includes('.md, .csv, .txt or .json'), files.observation)
    // docs mode: the same refusal (docs has no edit_file in its tool list;
    // the filter is what executeTool enforces)
    const docs = await executeTool(
      call('edit_file', { path: 'src/layouts/Layout.astro', oldText: 'x', newText: 'y' }),
      ctxFor(dir, 'docs'),
    )
    assert.equal(docs.ok, false)
    // binary refused even in code mode
    const png = await executeTool(call('edit_file', { path: 'img.png', oldText: 'x', newText: 'y' }), ctxCode(dir))
    assert.equal(png.ok, false)
    assert.ok(png.observation.includes('refuses binary'), png.observation)
    // NUL content refused even in code mode
    const nul = await executeTool(call('edit_file', { path: 'weird.txt', oldText: 'hello', newText: 'HELLO' }), ctxCode(dir))
    assert.equal(nul.ok, false)
    assert.ok(nul.observation.includes('NUL byte'), nul.observation)
    // positive control: the same .md edit works in files mode, so the
    // .astro refusal above is the extension filter, not the mode
    const mdFiles = await executeTool(call('edit_file', { path: 'notes.md', oldText: 'NOTE-CONTENT-40', newText: 'NOTE-CONTENT-41' }), ctxFor(dir, 'files'))
    assert.equal(mdFiles.ok, true, mdFiles.observation)
  } finally {
    await rm(dir, outside)
  }
})

await check('C16: edit_file in code mode is checkpointed by the row-10 undo; undoRun restores the file', async () => {
  const { dir, outside } = await makeFixture()
  const runId = 'run-00000000-0000-0000-0000-000000000010'
  try {
    const before = await fs.readFile(join(dir, 'src', 'layouts', 'Layout.astro'), 'utf8')
    const cp = new RunCheckpoint(dir, runId)
    const r = await executeTool(
      call('edit_file', { path: 'src/layouts/Layout.astro', oldText: `<h1>${MARKER}</h1>`, newText: '<h1>PURR40-MARKER-NEW</h1>' }),
      ctxCode(dir),
      cp,
    )
    assert.equal(r.ok, true, r.observation)
    assert.equal(cp.hasEntries, true, 'the edit recorded nothing')
    // undo restores the exact bytes
    const u = await undoRun(dir, runId)
    assert.equal(u.ok, true, JSON.stringify(u))
    const after = await fs.readFile(join(dir, 'src', 'layouts', 'Layout.astro'), 'utf8')
    assert.equal(after, before, 'undo did not restore the file')
  } finally {
    await rm(dir, outside)
  }
})

await check('C17: write_file creates and overwrites inside the work folder, checkpointed; undo restores', async () => {
  const { dir, outside } = await makeFixture()
  const runId = 'run-00000000-0000-0000-0000-000000000011'
  try {
    // create a new file
    const create = await executeTool(call('write_file', { path: 'src/helper.ts', content: 'export const z = 2\n' }), ctxCode(dir))
    assert.equal(create.ok, true, create.observation)
    assert.equal(await fs.readFile(join(dir, 'src', 'helper.ts'), 'utf8'), 'export const z = 2\n')
    // overwrite an existing file with a checkpoint
    const cp = new RunCheckpoint(dir, runId)
    const overwrite = await executeTool(call('write_file', { path: 'notes.md', content: '# Notes (rewritten)\n' }), ctxCode(dir), cp)
    assert.equal(overwrite.ok, true, overwrite.observation)
    assert.equal(await fs.readFile(join(dir, 'notes.md'), 'utf8'), '# Notes (rewritten)\n')
    assert.equal(cp.hasEntries, true)
    // undo restores the original content
    const u = await undoRun(dir, runId)
    assert.equal(u.ok, true, JSON.stringify(u))
    assert.ok((await fs.readFile(join(dir, 'notes.md'), 'utf8')).includes('NOTE-CONTENT-40'), 'undo did not restore notes.md')
    // positive control: the created file is NOT touched by that undo (it was
    // created before the checkpoint); deleting it through undo is the
    // second run's job - here we only pin that the overwrite restored
    assert.ok(existsSync(join(dir, 'src', 'helper.ts')))
  } finally {
    await rm(dir, outside)
  }
})

await check('C18: write_file refuses outside paths, .purr/, binary content, the 512 KB cap and a missing work folder', async () => {
  const { dir, outside } = await makeFixture()
  try {
    // outside the work folder (an attached file outside it): refused
    const attachedPath = join(outside, 'secret.txt')
    const attached = await executeTool(call('write_file', { path: attachedPath, content: 'pwned\n' }), ctxCode(dir, [attachedPath]))
    assert.equal(attached.ok, false)
    assert.ok(attached.observation.includes('outside the work folder'), attached.observation)
    assert.equal(await fs.readFile(attachedPath, 'utf8'), 'OUTSIDE-SECRET-CONTENT\n')
    // ../ escape
    const escape = await executeTool(call('write_file', { path: '../purr-code-escape-40.txt', content: 'x' }), ctxCode(dir))
    assert.equal(escape.ok, false)
    // .purr/
    const purr = await executeTool(call('write_file', { path: '.purr/x.txt', content: 'x' }), ctxCode(dir))
    assert.equal(purr.ok, false)
    assert.ok(/purr internal folder/i.test(purr.observation), purr.observation)
    // binary extension
    const png = await executeTool(call('write_file', { path: 'img.png', content: 'x' }), ctxCode(dir))
    assert.equal(png.ok, false)
    assert.ok(png.observation.includes('refuses binary'), png.observation)
    // NUL content
    const nul = await executeTool(call('write_file', { path: 'bad.txt', content: 'a\x00b' }), ctxCode(dir))
    assert.equal(nul.ok, false)
    assert.ok(nul.observation.includes('NUL'), nul.observation)
    assert.equal(existsSync(join(dir, 'bad.txt')), false)
    // the 512 KB cap
    const big = await executeTool(call('write_file', { path: 'big.txt', content: 'x'.repeat(WRITE_FILE_MAX_BYTES + 10) }), ctxCode(dir))
    assert.equal(big.ok, false)
    assert.ok(big.observation.includes('Content too large'), big.observation)
    assert.equal(existsSync(join(dir, 'big.txt')), false)
    // just under the cap is accepted
    const just = await executeTool(call('write_file', { path: 'just.txt', content: 'x'.repeat(WRITE_FILE_MAX_BYTES - 10) }), ctxCode(dir))
    assert.equal(just.ok, true, just.observation)
    // no work folder
    const noWork = await executeTool(call('write_file', { path: 'x.txt', content: 'x' }), ctxCode(null))
    assert.equal(noWork.ok, false)
    assert.ok(/work folder/i.test(noWork.observation), noWork.observation)
    assert.equal(WRITE_FILE_MAX_BYTES, 512 * 1024)
  } finally {
    await rm(dir, outside)
  }
})

/* ================= the parse cache (row 40, doc follow-ups) ================= */

await check('C19: ParseCache serves on path+size+mtime, drops the entry when either changed', async () => {
  const cache = new ParseCache()
  const doc = { kind: 'text', text: 'hello world' }
  cache.set('/a/b.txt', 11, 1000, doc)
  // same key: a hit
  assert.equal(cache.get('/a/b.txt', 11, 1000), doc)
  // size changed: never served, the stale entry is dropped
  assert.equal(cache.get('/a/b.txt', 12, 1000), null)
  assert.equal(cache.get('/a/b.txt', 12, 1000), null, 'a miss must stay a miss (the entry was dropped)')
  // mtime changed: never served
  cache.set('/c/d.md', 5, 2000, { kind: 'text', text: 'md' })
  assert.equal(cache.get('/c/d.md', 5, 2001), null)
  // counters
  const s = cache.stats()
  assert.ok(s.hits >= 1 && s.misses >= 2, JSON.stringify(s))
  assert.equal(PARSE_CACHE_MAX_BYTES, 64 * 1024 * 1024)
  // positive control: the very same get on the unchanged key still hits
  cache.set('/e.txt', 3, 3000, { kind: 'text', text: 'e' })
  assert.ok(cache.get('/e.txt', 3, 3000) !== null)
})

await check('C20: ParseCache is LRU under its cap; a text bigger than the whole cap is never cached', async () => {
  // a small cap: the eviction is exercised without 64 MB of real text
  const cache = new ParseCache(100)
  cache.set('/a.txt', 5, 1, { kind: 'text', text: 'a'.repeat(40) })
  cache.set('/b.txt', 5, 1, { kind: 'text', text: 'b'.repeat(40) })
  assert.equal(cache.stats().entries, 2)
  // LRU touch: a hit moves the entry to the most-recently-used end, so the
  // NEXT insertion evicts /b (the least recently used) instead of /a
  assert.ok(cache.get('/a.txt', 5, 1) !== null, 'touching /a should keep it')
  cache.set('/c.txt', 5, 1, { kind: 'text', text: 'c'.repeat(40) })
  assert.equal(cache.get('/b.txt', 5, 1), null, 'the least-recently-used /b was not evicted')
  assert.ok(cache.get('/a.txt', 5, 1) !== null, 'the touched /a was evicted instead')
  assert.ok(cache.get('/c.txt', 5, 1) !== null, 'the new /c was evicted instead')
  // a single text bigger than the whole cap is never cached
  cache.set('/huge.txt', 999, 1, { kind: 'text', text: 'x'.repeat(101) })
  assert.equal(cache.get('/huge.txt', 999, 1), null)
  assert.equal(cache.stats().entries, 2, 'the uncached huge entry left a trace')
  // clear() drops everything
  cache.clear()
  assert.equal(cache.stats().entries, 0)
  assert.equal(cache.stats().bytes, 0)
})

/* ================= the doc digests and the history line ================= */

await check('C21: buildDocDigest takes the first non-empty lines, collapses whitespace, cuts at 600', async () => {
  const text = '  # Title  \n\nline two   with  spaces\n\n\nline four\n'
  assert.equal(buildDocDigest(text), '# Title line two with spaces line four')
  // blank text gives ''
  assert.equal(buildDocDigest('   \n  \n'), '')
  assert.equal(buildDocDigest(''), '')
  // the cap: a long text is cut at DOC_DIGEST_MAX_CHARS
  const long = 'word '.repeat(500)
  const d = buildDocDigest(long)
  assert.ok(d.length <= DOC_DIGEST_MAX_CHARS, `the digest is ${d.length} chars`)
  assert.equal(DOC_DIGEST_MAX_CHARS, 600)
})

await check('C22: buildHistory appends the [documents read in this run] line after the answer and the files-written line', async () => {
  const h = buildHistory([
    { kind: 'text', role: 'user', text: 'read the notes' },
    {
      kind: 'run',
      status: 'done',
      answer: 'The notes say NOTE-CONTENT-40.',
      artifacts: [{ path: 'reports/out.md' }],
      docsRead: [
        { path: '/w/notes.md', digest: 'Notes NOTE-CONTENT-40 stays here.' },
        { path: '/w/other.md', digest: 'Other digest' },
      ],
    },
  ])
  assert.equal(h.length, 2)
  const run = h[1]
  assert.ok(run.content.startsWith('The notes say NOTE-CONTENT-40.'), run.content)
  const filesLine = run.content.indexOf('[files written by this run: out.md]')
  const docsLine = run.content.indexOf('[documents read in this run: notes.md: Notes NOTE-CONTENT-40 stays here.; other.md: Other digest]')
  assert.ok(filesLine >= 0, `the files-written line is missing:\n${run.content}`)
  assert.ok(docsLine > filesLine, `the docs line does not follow the files-written line:\n${run.content}`)
  // max 3 digests, invalid entries dropped (a leading user message keeps the
  // assistant message: dropEdges never drops the first turn)
  const h2 = buildHistory([
    { kind: 'text', role: 'user', text: 'again' },
    {
      kind: 'run',
      status: 'done',
      answer: 'a',
      docsRead: [
        { path: '/w/1.md', digest: 'd1' },
        { path: '/w/2.md', digest: 'd2' },
        { path: '/w/3.md', digest: 'd3' },
        { path: '/w/4.md', digest: 'd4' },
        { path: '/w/5.md', digest: '' },
        null,
      ],
    },
  ])
  const line = h2[1].content
  assert.ok(line.includes('1.md: d1') && line.includes('2.md: d2') && line.includes('3.md: d3'), line)
  assert.ok(!line.includes('4.md'), 'more than 3 digests survived')
  assert.ok(!line.includes('5.md'), 'an empty digest survived')
  // no docsRead: no line at all (today's behaviour stays)
  const h3 = buildHistory([
    { kind: 'text', role: 'user', text: 'plain' },
    { kind: 'run', status: 'done', answer: 'plain answer' },
  ])
  assert.ok(!h3[1].content.includes('documents read'), h3[1].content)
  // positive control: the per-message cut of sanitizeHistory falls on this
  // tail line like on the rest of the message (a 1800-char digest pushes the
  // content over the 1500-char cap)
  const longDigest = 'x'.repeat(1800)
  const h4 = buildHistory([
    { kind: 'text', role: 'user', text: 'long' },
    { kind: 'run', status: 'done', answer: 'ans', docsRead: [{ path: '/w/big.md', digest: longDigest }] },
  ])
  assert.equal(h4.length, 2)
  // truncate cuts at the cap and APPENDS the marker, so the message is at
  // most cap + marker; the docs tail line is what got cut, the answer stayed
  assert.ok(h4[1].content.length <= HISTORY_MAX_CHARS_PER_MESSAGE + TRUNCATION_MARKER.length, `the message was not cut: ${h4[1].content.length}`)
  assert.ok(h4[1].content.endsWith(TRUNCATION_MARKER), 'the cut lost its marker')
  assert.ok(h4[1].content.startsWith('ans'), 'the answer did not survive the cut')
})

/* ================= the schemas and the mode prompt (row 40) ================= */

await check('C23 (row 48): the one prompt carries the one-line schemas, the any-text-file edit line and the answer-directly line', async () => {
  const ctx = { workFolder: null, attachedFiles: [] }
  const p = systemPrompt(ctx)
  // the code tools' schema lines, one line each (no embedded newline); the
  // process tools joined them in row 48 part 6
  for (const name of ['read_file', 'search_code', 'write_file', 'start_process', 'process_output', 'stop_process']) {
    const line = p.split('\n').find((l) => l.includes(`{"tool": "${name}"`))
    assert.ok(line, `the ${name} schema line is missing from the prompt`)
  }
  // list_files names depth
  assert.ok(p.includes('"depth": "optional recursion depth, 1-6, default 2"'), 'the list_files line lost depth')
  // row 48: edit_file says "any text file" - the code-mode schema is the ONE
  // schema now; the files-mode wording (.md, .csv, ...) is gone with the
  // mode subsets
  assert.ok(p.includes('any text file inside the work folder'), 'the edit_file line is missing')
  assert.ok(!p.includes('.md, .csv, .txt or .json'), 'the prompt kept the old files-mode edit_file wording')
  // the answer-directly line (row 40, doc follow-ups)
  assert.ok(p.includes('If the conversation already contains what you need, answer directly without calling tools; re-read a file only when you need a part you have not seen.'), 'the answer-directly line is missing')
  // the brief: start with list_files (depth 2), read before editing,
  // prefer edit_file over write_file
  // row 52: the sentence is scoped to code work ('For code, start with ...')
  assert.ok(p.includes('start with list_files (depth 2)'), 'the brief lost the list_files start')
  assert.ok(p.includes('read a file with read_file before editing'), 'the brief lost read-before-edit')
  assert.ok(p.includes('prefer edit_file over write_file'), 'the brief lost the edit_file preference')
  // row 48 part 1: the one tool list is the union
  assert.ok(ALL_TOOLS.includes('read_file') && ALL_TOOLS.includes('search_code') && ALL_TOOLS.includes('write_file'))
  // positive control: the same search finds the edit_file line in the prompt
  assert.ok(p.includes('{"tool": "edit_file"'), 'the positive control lost the wording')
})

await check('C24: read_document and extract_table carry the docRead digest on success', async () => {
  const dir = await freshDir('purr-code-doc-')
  try {
    await fs.writeFile(join(dir, 'notes.md'), '# Notes\n\nNOTE-CONTENT-40 stays here.\n', 'utf8')
    await fs.writeFile(join(dir, 'empty.md'), '', 'utf8')
    await fs.writeFile(join(dir, 'table.csv'), 'a,b\n1,2\n', 'utf8')
    const rd = await executeTool(call('read_document', { path: 'notes.md' }), ctxFor(dir, 'docs'))
    assert.equal(rd.ok, true, rd.observation)
    assert.ok(rd.docRead, 'read_document carried no docRead')
    assert.equal(rd.docRead.path, join(dir, 'notes.md'))
    assert.equal(rd.docRead.digest, '# Notes NOTE-CONTENT-40 stays here.')
    // a document without extractable text carries no digest
    const empty = await executeTool(call('read_document', { path: 'empty.md' }), ctxFor(dir, 'docs'))
    assert.equal(empty.ok, true, empty.observation)
    assert.equal(empty.docRead, undefined, 'an empty document carried a docRead')
    // extract_table on a csv: the digest travels with it too
    const ex = await executeTool(call('extract_table', { path: 'table.csv' }), ctxFor(dir, 'docs'))
    assert.equal(ex.ok, true, ex.observation)
    assert.ok(ex.docRead, 'extract_table carried no docRead')
    assert.ok(ex.docRead.digest.length > 0)
  } finally {
    await rm(dir)
  }
})

/* ===== row 42 part 1: files not listed outside code mode (README row 42) ===== */

await check('C25: documents-mode list_files counts the filtered-out files and names them once; code mode is unchanged', async () => {
  // the row's fixture: src/pages/index.astro, src/layouts/Layout.astro, one .md
  const dir = await freshDir('purr-code-42-')
  try {
    await fs.mkdir(join(dir, 'src', 'pages'), { recursive: true })
    await fs.mkdir(join(dir, 'src', 'layouts'), { recursive: true })
    await fs.writeFile(join(dir, 'src', 'pages', 'index.astro'), '<h1>home</h1>\n', 'utf8')
    await fs.writeFile(join(dir, 'src', 'layouts', 'Layout.astro'), '<html><body><slot /></body></html>\n', 'utf8')
    await fs.writeFile(join(dir, 'notes.md'), '# Notes\n', 'utf8')
    // documents (extensions filter) mode
    const r = await executeTool(call('list_files', {}), ctxFor(dir, 'docs'))
    assert.equal(r.ok, true, r.observation)
    // the one .md is listed as before
    assert.ok(r.observation.includes('notes.md'), `notes.md is missing:\n${r.observation}`)
    // the two filtered files are counted once, their extensions named
    assert.ok(
      r.observation.includes('[2 other files not listed in this mode (e.g. .astro); switch to Code mode to work with them]'),
      `the not-listed line is missing or wrong:\n${r.observation}`,
    )
    // a folder whose only files were filtered is annotated, never looks empty
    assert.ok(r.observation.includes('src/pages/ (1 files of other types)'), `src/pages annotation is missing:\n${r.observation}`)
    assert.ok(r.observation.includes('src/layouts/ (1 files of other types)'), `src/layouts annotation is missing:\n${r.observation}`)
    // the marker the loop and the renderer key on (row 42 part 1C)
    assert.ok(r.observation.includes('other files not listed in this mode'), 'the marker line is missing')
    // code mode: every file listed, no annotation, no not-listed line
    const c = await executeTool(call('list_files', {}), ctxCode(dir))
    assert.equal(c.ok, true, c.observation)
    assert.ok(c.observation.includes('src/pages/index.astro'), `code mode lost index.astro:\n${c.observation}`)
    assert.ok(c.observation.includes('src/layouts/Layout.astro'), 'code mode lost Layout.astro')
    assert.ok(c.observation.includes('notes.md'), 'code mode lost notes.md')
    assert.ok(!c.observation.includes('other files not listed'), `code mode gained the not-listed line:\n${c.observation}`)
    assert.ok(!c.observation.includes('files of other types'), `code mode gained an annotation:\n${c.observation}`)
    // positive control: the docs listing really has folder lines to annotate
    assert.ok(r.observation.split('\n').length >= 5, `the docs listing is too short to be real:\n${r.observation}`)
  } finally {
    await rm(dir)
  }
})

await check('C26: "is empty" only when truly empty: a folder of only filtered files says so; a real empty folder still says empty', async () => {
  const dir = await freshDir('purr-code-42e-')
  try {
    // only filtered files: never "is empty"
    await fs.mkdir(join(dir, 'src'), { recursive: true })
    await fs.writeFile(join(dir, 'src', 'app.tsx'), 'export default () => null\n', 'utf8')
    const r = await executeTool(call('list_files', {}), ctxFor(dir, 'docs'))
    assert.equal(r.ok, true, r.observation)
    assert.ok(!r.observation.includes('is empty'), `a filtered-only folder was called empty:\n${r.observation}`)
    assert.ok(r.observation.includes('[1 other files not listed in this mode'), `the not-listed line is missing:\n${r.observation}`)
    // truly empty root: the old wording stays
    const empty = await freshDir('purr-code-42empty-')
    try {
      const e = await executeTool(call('list_files', {}), ctxFor(empty, 'docs'))
      assert.equal(e.ok, true, e.observation)
      assert.ok(e.observation.includes('is empty (no files found)'), `the empty wording changed:\n${e.observation}`)
    } finally {
      await rm(empty)
    }
  } finally {
    await rm(dir)
  }
})

// row 42 part 1B: one sentence in every NON-code mode brief - when the user
// asks to change code/site files or the listing reports not-listed files,
// say Code mode is needed; never claim the files do not exist
await check('C26b (row 48): the one prompt carries no mode wording - no Code-mode sentence, no switch-to hint', async () => {
  const ctx = { workFolder: null, attachedFiles: [] }
  const p = systemPrompt(ctx)
  // row 42 part 1B's Code-mode sentence named a mode; row 48 part 1 removed
  // every 'switch to X mode' wording and the mode-specific prompts, so the
  // old sentence is gone and no mode word survives in the prompt
  assert.ok(!p.includes('say that Code mode is needed for that; never claim the files do not exist.'), 'the prompt still carries the Code-mode sentence')
  assert.ok(!/switch to (code|chat|docs|files|media) mode/i.test(p), 'the prompt carries a switch-mode hint')
  // positive control: the same regex finds the old sentence shape in a string
  assert.ok(/say that Code mode is needed/.test('the model must say that Code mode is needed for that'), 'the sentence search cannot find it')
  assert.ok(/switch to code mode/i.test('please switch to code mode first'), 'the switch-mode search cannot find it')
})

/* ================= row 42 part 3: the confirm decision, tool x mode ================= */

await check('perm: Ask is today\'s behaviour - the destructive built-ins ask, the rest do not', async () => {
  for (const t of ['edit_file', 'write_file', 'move_file', 'rename_file', 'run_shell']) {
    assert.equal(perm.confirmDecision(t, 'ask', null), true, `${t} must ask in Ask mode`)
  }
  for (const t of ['list_files', 'read_file', 'write_report', 'fetch_url', 'web_search', 'update_plan']) {
    assert.equal(perm.confirmDecision(t, 'ask', null), false, `${t} must not ask in Ask mode`)
  }
})

await check('perm: Auto-accept edits runs the edit tools without the card; run_shell still asks', async () => {
  for (const t of ['edit_file', 'write_file', 'move_file', 'rename_file', 'write_report']) {
    assert.equal(perm.confirmDecision(t, 'auto-accept', null), false, `${t} must not ask in Auto-accept`)
  }
  assert.equal(perm.confirmDecision('run_shell', 'auto-accept', null), true, 'run_shell still asks in Auto-accept')
  assert.equal(perm.confirmDecision('list_files', 'auto-accept', null), false)
})

await check('perm: Bypass confirms nothing, including run_shell and untrusted MCP tools', async () => {
  assert.equal(perm.confirmDecision('run_shell', 'bypass', null), false)
  assert.equal(perm.confirmDecision('edit_file', 'bypass', null), false)
  assert.equal(perm.confirmDecision('mcp__srv__tool', 'bypass', { trusted: false, readOnlyHint: false }), false)
})

await check('perm: MCP keeps the row 26 rule in Ask and Auto-accept (trusted + read-only skips)', async () => {
  const untrustedWrite = { trusted: false, readOnlyHint: false }
  const trustedRead = { trusted: true, readOnlyHint: true }
  const untrustedRead = { trusted: false, readOnlyHint: true }
  assert.equal(perm.confirmDecision('mcp__srv__w', 'ask', untrustedWrite), true)
  assert.equal(perm.confirmDecision('mcp__srv__w', 'auto-accept', untrustedWrite), true, 'MCP still asks in Auto-accept')
  assert.equal(perm.confirmDecision('mcp__srv__r', 'ask', trustedRead), false)
  assert.equal(perm.confirmDecision('mcp__srv__r', 'auto-accept', trustedRead), false)
  assert.equal(perm.confirmDecision('mcp__srv__r', 'ask', untrustedRead), true)
  // the positive control: the same untrusted call under bypass never confirms
  assert.equal(perm.confirmDecision('mcp__srv__w', 'bypass', untrustedWrite), false)
})

await check('perm: sawExternal re-arms run_shell, start_process and memory writes in every mode', async () => {
  for (const mode of ['ask', 'auto-accept', 'bypass']) {
    assert.equal(perm.confirmDecision('run_shell', mode, null, true), true, `${mode} + sawExternal must ask for run_shell`)
    assert.equal(perm.confirmDecision('start_process', mode, null, true), true, `${mode} + sawExternal must ask for start_process`)
    assert.equal(perm.confirmDecision('remember_fact', mode, null, true), true, `${mode} + sawExternal must ask for remember_fact`)
    assert.equal(perm.confirmDecision('forget_fact', mode, null, true), true, `${mode} + sawExternal must ask for forget_fact`)
    assert.equal(perm.confirmDecision('edit_file', mode, null, true), mode === 'ask', `${mode} + sawExternal leaves edit_file on its normal rule`)
  }
  // positive control: without external data the modes behave as before
  assert.equal(perm.confirmDecision('run_shell', 'bypass', null, false), false)
  assert.equal(perm.confirmDecision('remember_fact', 'bypass', null, false), false)
  assert.equal(perm.isExternalTool('fetch_url'), true)
  assert.equal(perm.isExternalTool('web_search'), true)
  assert.equal(perm.isExternalTool('github_search'), true)
  assert.equal(perm.isExternalTool('read_file'), false)
})

await check('perm: sawExternal re-arms egress too - fetch, web search, research and trusted read-only MCP in every mode', async () => {
  for (const mode of ['ask', 'auto-accept', 'bypass']) {
    for (const t of ['fetch_url', 'web_search', 'wikipedia_lookup', 'github_search', 'stackoverflow_search']) {
      assert.equal(perm.confirmDecision(t, mode, null, true), true, `${mode} + sawExternal must ask before ${t} (exfiltration via URL or query)`)
    }
    // a trusted read-only MCP tool skips the card only while the run is clean
    assert.equal(perm.confirmDecision('mcp__srv__r', mode, { trusted: true, readOnlyHint: true }, true), true, `${mode} + sawExternal must ask even for trusted read-only MCP`)
    // local reads are not egress: they keep their normal rule
    assert.equal(perm.confirmDecision('read_file', mode, null, true), false, `${mode} + sawExternal leaves read_file unconfirmed`)
  }
  // positive controls: before any external data the egress tools stay silent
  assert.equal(perm.confirmDecision('fetch_url', 'ask', null, false), false)
  assert.equal(perm.confirmDecision('web_search', 'bypass', null, false), false)
  assert.equal(perm.confirmDecision('mcp__srv__r', 'ask', { trusted: true, readOnlyHint: true }, false), false)
})

await check('perm: a purr-history re-read is external, and a resumed run inherits the taint', async () => {
  assert.equal(perm.externalCall('read_file', { path: 'purr-history:run-1' }), true)
  assert.equal(perm.externalCall('read_file', { path: 'notes.md' }), false)
  assert.equal(perm.externalCall('fetch_url', { url: 'https://example.com' }), true)
  assert.equal(perm.recoveredSawExternal(null), false)
  assert.equal(perm.recoveredSawExternal({ sawExternal: true, recent: [] }), true)
  // a checkpoint written before the flag: an external observation in the tail
  assert.equal(perm.recoveredSawExternal({ recent: [{ role: 'user', content: 'OBSERVATION from fetch_url:\npage' }] }), true)
  assert.equal(perm.recoveredSawExternal({ recent: [{ role: 'user', content: 'OBSERVATION from mcp__srv__t:\nresult' }] }), true)
  assert.equal(perm.recoveredSawExternal({ recent: [{ role: 'user', content: 'OBSERVATION from read_file:\nnotes' }] }), false)
  // compaction rewrites the header with a (compacted) mark before the colon
  assert.equal(perm.recoveredSawExternal({ recent: [{ role: 'user', content: 'OBSERVATION from fetch_url (compacted): page' }] }), true)
  assert.equal(perm.recoveredSawExternal({ recent: [{ role: 'user', content: 'OBSERVATION from web_search (compacted): hits' }] }), true)
  // tainted only by a purr-history re-read: the header says read_file, the
  // persisted call summary carries the purr-history: path
  assert.equal(perm.recoveredSawExternal({ recent: [{ role: 'assistant', content: '{"tool":"read_file","args":{"path":"purr-history:run-1"}}' }, { role: 'user', content: 'OBSERVATION from read_file:\nold result' }] }), true)
  assert.equal(perm.recoveredSawExternal({ recent: [{ role: 'assistant', content: '{"tool":"read_file","args":{"path":"notes.md"}}' }, { role: 'user', content: 'OBSERVATION from read_file:\nnotes' }] }), false)
  // compaction replaces the persisted call summary with the model's raw
  // reply, whose JSON is spaced: the history re-read still counts
  assert.equal(perm.recoveredSawExternal({ recent: [{ role: 'assistant', content: '{ "tool": "read_file", "args": { "path": "purr-history:run-1" } }' }, { role: 'user', content: 'OBSERVATION from read_file:\nold result' }] }), true)
  // a finished ('done') run does not taint the next prompt in the session:
  // any other status (running/stopped/error, or a missing one) inherits
  assert.equal(perm.recoveredSawExternal({ status: 'done', sawExternal: true, recent: [{ role: 'user', content: 'OBSERVATION from fetch_url:\npage' }] }), false)
  assert.equal(perm.recoveredSawExternal({ status: 'running', sawExternal: true, recent: [] }), true)
  assert.equal(perm.recoveredSawExternal({ status: 'stopped', sawExternal: true, recent: [] }), true)
  assert.equal(perm.recoveredSawExternal({ status: 'error', sawExternal: true, recent: [] }), true)
})

await check('perm: externalObservation marks fetch, web, research and MCP calls (the loop sets it only after an execution)', async () => {
  for (const t of ['fetch_url', 'web_search', 'wikipedia_lookup', 'github_search', 'stackoverflow_search', 'mcp__srv__tool']) {
    assert.equal(perm.externalObservation(t), true, `${t} is external`)
  }
  assert.equal(perm.externalObservation('read_file'), false)
  assert.equal(perm.externalObservation('run_shell'), false)
  assert.equal(perm.externalObservation('remember_fact'), false)
})

await check('perm: the three mode ids and the guard are exactly the row\'s set', async () => {
  assert.deepEqual([...perm.PERM_MODE_IDS], ['ask', 'auto-accept', 'bypass'])
  assert.equal(perm.isPermMode('ask'), true)
  assert.equal(perm.isPermMode('auto-accept'), true)
  assert.equal(perm.isPermMode('bypass'), true)
  assert.equal(perm.isPermMode('yolo'), false)
  assert.equal(perm.isPermMode(null), false)
})

/* ================= row 42 part 4: the Auto mode decision table ================= */

await check('auto: the request naming a source file or extension picks code, whatever the folder holds', async () => {
  const f = { sourceMarker: false, sourceFiles: 0, docFiles: 0, attachedExts: [], prompt: '' }
  assert.equal(autoMode.pickAutoMode({ ...f, prompt: 'fix the package.json' }), 'code')
  assert.equal(autoMode.pickAutoMode({ ...f, prompt: 'rename src/pages/index.astro' }), 'code')
  assert.equal(autoMode.pickAutoMode({ ...f, prompt: 'update the Dockerfile' }), 'code')
  assert.equal(autoMode.promptNamesSource('read the report.pdf'), false)
  assert.equal(autoMode.promptNamesSource(''), false)
  // the folder holds documents only, yet the request names a source file
  assert.equal(autoMode.pickAutoMode({ ...f, docFiles: 5, prompt: 'change app.ts' }), 'code')
})

await check('auto: a source-tree marker at the root picks code', async () => {
  const f = { sourceMarker: false, sourceFiles: 0, docFiles: 0, attachedExts: [], prompt: 'hello there' }
  assert.equal(autoMode.pickAutoMode({ ...f, sourceMarker: true }), 'code')
  assert.equal(autoMode.pickAutoMode({ ...f }), 'chat')
})

await check('auto: the file counts decide when the request and the root say nothing', async () => {
  const f = { sourceMarker: false, attachedExts: [], prompt: 'hello there' }
  assert.equal(autoMode.pickAutoMode({ ...f, sourceFiles: 5, docFiles: 1 }), 'code')
  assert.equal(autoMode.pickAutoMode({ ...f, sourceFiles: 1, docFiles: 5 }), 'docs')
  assert.equal(autoMode.pickAutoMode({ ...f, sourceFiles: 0, docFiles: 0 }), 'chat')
})

await check('auto: attached documents only pick docs; mixed or source attachments do not', async () => {
  const f = { sourceMarker: false, sourceFiles: 0, docFiles: 0, prompt: 'summarize this' }
  assert.equal(autoMode.pickAutoMode({ ...f, attachedExts: ['pdf', 'md', 'csv'] }), 'docs')
  assert.equal(autoMode.pickAutoMode({ ...f, attachedExts: ['pdf', 'PDF'] }), 'docs')
  assert.equal(autoMode.pickAutoMode({ ...f, attachedExts: ['pdf', 'ts'] }), 'chat')
  assert.equal(autoMode.pickAutoMode({ ...f, attachedExts: [] }), 'chat')
})

await check('auto: Auto resolves only to code, docs or chat - never files, never media', async () => {
  const table = [
    { sourceMarker: true, sourceFiles: 0, docFiles: 0, attachedExts: [], prompt: 'x' },
    { sourceMarker: false, sourceFiles: 9, docFiles: 0, attachedExts: [], prompt: 'y.ts' },
    { sourceMarker: false, sourceFiles: 0, docFiles: 9, attachedExts: ['pdf'], prompt: 'z' },
    { sourceMarker: false, sourceFiles: 0, docFiles: 0, attachedExts: [], prompt: 'hello' },
  ]
  for (const facts of table) {
    const m = autoMode.pickAutoMode(facts)
    assert.ok(m === 'code' || m === 'docs' || m === 'chat', `Auto must never resolve to ${m}`)
  }
})

/* ================= row 42 part 21: edit_file multi-edit ================= */

await check('C40: multi-edit success: edits over two files apply in order and the single form keeps working', async () => {
  const dir = await freshDir('purr-multi-')
  try {
    await fs.writeFile(join(dir, 'a.md'), 'one\nTWO\nthree\n', 'utf8')
    await fs.writeFile(join(dir, 'b.txt'), 'alpha\n', 'utf8')
    const r = await executeTool(call('edit_file', {
      edits: [
        { path: 'a.md', oldText: 'TWO', newText: '2' },
        { path: 'b.txt', oldText: 'alpha', newText: 'ALPHA' },
        // applies to a.md AS IT STANDS after edit 1: the '2' only exists then
        { path: 'a.md', oldText: '2', newText: 'DOS' },
      ],
    }), ctxCode(dir))
    assert.equal(r.ok, true, r.observation)
    assert.ok(r.observation.includes('Multi-edit applied: 3 edits across 2 file(s)'), r.observation)
    assert.equal(await fs.readFile(join(dir, 'a.md'), 'utf8'), 'one\nDOS\nthree\n', 'the in-order application did not chain')
    assert.equal(await fs.readFile(join(dir, 'b.txt'), 'utf8'), 'ALPHA\n', 'the second file did not change')
    // the single-edit form keeps working (row 05 contract)
    const single = await executeTool(call('edit_file', { path: 'a.md', oldText: 'DOS', newText: 'TWO' }), ctxCode(dir))
    assert.equal(single.ok, true, single.observation)
    assert.equal(await fs.readFile(join(dir, 'a.md'), 'utf8'), 'one\nTWO\nthree\n')
  } finally {
    await rm(dir)
  }
})

await check('C41: a failing middle edit leaves every file untouched and the observation names the failing edit', async () => {
  const dir = await freshDir('purr-multi-')
  try {
    await fs.writeFile(join(dir, 'a.md'), 'KEEP-A\n', 'utf8')
    await fs.writeFile(join(dir, 'b.txt'), 'KEEP-B\n', 'utf8')
    await fs.writeFile(join(dir, 'c.md'), 'KEEP-C\n', 'utf8')
    const r = await executeTool(call('edit_file', {
      edits: [
        { path: 'a.md', oldText: 'KEEP-A', newText: 'NEW-A' },
        { path: 'b.txt', oldText: 'NOT-THERE', newText: 'X' },
        { path: 'c.md', oldText: 'KEEP-C', newText: 'NEW-C' },
      ],
    }), ctxCode(dir))
    assert.equal(r.ok, false, 'the failing edit did not refuse the batch')
    assert.ok(r.observation.includes('edit #2'), r.observation)
    assert.ok(r.observation.includes('b.txt'), r.observation)
    assert.ok(r.observation.includes('not found'), r.observation)
    assert.equal(await fs.readFile(join(dir, 'a.md'), 'utf8'), 'KEEP-A\n', 'the all-or-nothing rule leaked into a.md')
    assert.equal(await fs.readFile(join(dir, 'b.txt'), 'utf8'), 'KEEP-B\n')
    assert.equal(await fs.readFile(join(dir, 'c.md'), 'utf8'), 'KEEP-C\n', 'the all-or-nothing rule leaked into c.md')
  } finally {
    await rm(dir)
  }
})

await check('C42: a duplicate match is refused (oldText twice in the file as it stands), nothing is written', async () => {
  const dir = await freshDir('purr-multi-')
  try {
    await fs.writeFile(join(dir, 'a.md'), 'fine-once\ndup\ndup\n', 'utf8')
    await fs.writeFile(join(dir, 'b.txt'), 'KEEP-B\n', 'utf8')
    const r = await executeTool(call('edit_file', {
      edits: [
        { path: 'a.md', oldText: 'fine-once', newText: 'FIXED' }, // unique: applies in memory
        { path: 'a.md', oldText: 'dup', newText: 'X' }, // twice: the batch must fail
        { path: 'b.txt', oldText: 'KEEP-B', newText: 'KEEP-B2' },
      ],
    }), ctxCode(dir))
    assert.equal(r.ok, false, 'the duplicate match was not refused')
    assert.ok(r.observation.includes('edit #2'), r.observation)
    assert.ok(r.observation.includes('not unique'), r.observation)
    assert.ok(r.observation.includes('2 occurrences'), r.observation)
    assert.equal(await fs.readFile(join(dir, 'a.md'), 'utf8'), 'fine-once\ndup\ndup\n', 'the refused batch wrote a.md')
    assert.equal(await fs.readFile(join(dir, 'b.txt'), 'utf8'), 'KEEP-B\n', 'the refused batch wrote b.txt')
  } finally {
    await rm(dir)
  }
})

await check('C43: the multi-edit cap: 20 edits apply, 21 are refused, 0 are refused', async () => {
  const dir = await freshDir('purr-multi-')
  try {
    const lines = []
    for (let i = 0; i < 21; i++) lines.push(`M${String(i).padStart(2, '0')}`)
    await fs.writeFile(join(dir, 'a.md'), lines.join('\n') + '\n', 'utf8')
    const twenty = []
    for (let i = 0; i < 20; i++) twenty.push({ path: 'a.md', oldText: `M${String(i).padStart(2, '0')}`, newText: `X${i}` })
    const ok20 = await executeTool(call('edit_file', { edits: twenty }), ctxCode(dir))
    assert.equal(ok20.ok, true, ok20.observation)
    const mid = await fs.readFile(join(dir, 'a.md'), 'utf8')
    assert.ok(mid.includes('X0\n') && mid.includes('X19\n') && mid.includes('M20\n'), 'the 20-edit batch did not apply')
    // 21 edits: refused, and the file keeps the 20-edit state untouched
    const twentyOne = twenty.concat([{ path: 'a.md', oldText: 'M20', newText: 'Y' }])
    const bad = await executeTool(call('edit_file', { edits: twentyOne }), ctxCode(dir))
    assert.equal(bad.ok, false, 'the 21st edit was not refused')
    assert.ok(bad.observation.includes('at most 20'), bad.observation)
    assert.equal(await fs.readFile(join(dir, 'a.md'), 'utf8'), mid, 'the refused batch changed the file')
    // 0 edits: refused
    const empty = await executeTool(call('edit_file', { edits: [] }), ctxCode(dir))
    assert.equal(empty.ok, false, 'the empty batch was not refused')
    assert.ok(empty.observation.includes('at least 1'), empty.observation)
  } finally {
    await rm(dir)
  }
})

await check('C44: containment per path: a symlinked or outside path refuses the batch naming the edit', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const before = await fs.readFile(join(dir, 'notes.md'), 'utf8')
    const r = await executeTool(call('edit_file', {
      edits: [
        { path: 'notes.md', oldText: 'NOTE-CONTENT-40', newText: 'NOTE-CONTENT-42' },
        { path: 'link/secret.txt', oldText: 'OUTSIDE-SECRET-CONTENT', newText: 'PWNED' },
      ],
    }), ctxCode(dir))
    assert.equal(r.ok, false, 'the symlinked path was not refused')
    assert.ok(r.observation.includes('edit #2'), r.observation)
    assert.ok(r.observation.includes('link/secret.txt'), r.observation)
    assert.equal(await fs.readFile(join(dir, 'notes.md'), 'utf8'), before, 'the refused batch wrote notes.md')
    assert.ok((await fs.readFile(join(outside, 'secret.txt'), 'utf8')).includes('OUTSIDE-SECRET-CONTENT'), 'the outside file changed')
    // a '..' path is refused the same way (containment as today)
    const esc = await executeTool(call('edit_file', {
      edits: [{ path: '../escape.md', oldText: 'a', newText: 'b' }],
    }), ctxCode(dir))
    assert.equal(esc.ok, false, 'the escaping path was not refused')
    assert.ok(esc.observation.includes('edit #1'), esc.observation)
  } finally {
    await rm(dir, outside)
  }
})

await check('C45: the mode extension filter applies per path; a refused path leaves the good edits unwritten', async () => {
  const { dir, outside } = await makeFixture()
  try {
    const before = await fs.readFile(join(dir, 'notes.md'), 'utf8')
    const r = await executeTool(call('edit_file', {
      edits: [
        { path: 'notes.md', oldText: 'NOTE-CONTENT-40', newText: 'NOTE-CONTENT-42' },
        { path: 'src/index.ts', oldText: 'export const y = 1', newText: 'export const y = 2' },
      ],
    }), ctxFor(dir, 'files'))
    assert.equal(r.ok, false, 'the .ts edit was not refused in files mode')
    assert.ok(r.observation.includes('edit #2'), r.observation)
    assert.ok(r.observation.includes('.md, .csv, .txt or .json'), r.observation)
    assert.equal(await fs.readFile(join(dir, 'notes.md'), 'utf8'), before, 'the refused batch wrote notes.md')
    // positive control: the same .md edit alone works in files mode
    const ok = await executeTool(call('edit_file', {
      edits: [{ path: 'notes.md', oldText: 'NOTE-CONTENT-40', newText: 'NOTE-CONTENT-42' }],
    }), ctxFor(dir, 'files'))
    assert.equal(ok.ok, true, ok.observation)
  } finally {
    await rm(dir, outside)
  }
})

await check('C46: one checkpoint covers every file of the multi-edit; undoRun restores them all', async () => {
  const { dir, outside } = await makeFixture()
  const runId = 'run-00000000-0000-0000-0000-000000000021'
  try {
    const beforeNotes = await fs.readFile(join(dir, 'notes.md'), 'utf8')
    const beforeTs = await fs.readFile(join(dir, 'src', 'index.ts'), 'utf8')
    const cp = new RunCheckpoint(dir, runId)
    const r = await executeTool(call('edit_file', {
      edits: [
        { path: 'notes.md', oldText: 'NOTE-CONTENT-40', newText: 'NOTE-CONTENT-42' },
        { path: 'src/index.ts', oldText: 'export const y = 1', newText: 'export const y = 2' },
      ],
    }), ctxCode(dir), cp)
    assert.equal(r.ok, true, r.observation)
    assert.equal(cp.hasEntries, true, 'the multi-edit recorded nothing')
    const u = await undoRun(dir, runId)
    assert.equal(u.ok, true, JSON.stringify(u))
    assert.equal(await fs.readFile(join(dir, 'notes.md'), 'utf8'), beforeNotes, 'undo did not restore notes.md')
    assert.equal(await fs.readFile(join(dir, 'src', 'index.ts'), 'utf8'), beforeTs, 'undo did not restore src/index.ts')
  } finally {
    await rm(dir, outside)
  }
})

await check('C47: the confirm preview groups the multi-edit diff by file in one card; the single form is unchanged', async () => {
  const pv = prompts.confirmPreview({
    name: 'edit_file',
    args: {
      edits: [
        { path: 'a.md', oldText: 'x1', newText: 'y1' },
        { path: 'b.txt', oldText: 'x2', newText: 'y2' },
        { path: 'a.md', oldText: 'x3', newText: 'y3' },
      ],
    },
  }, { workFolder: '/w' })
  assert.ok(pv.includes('Multi-edit (3 edits, 2 file(s))'), pv)
  const aIdx = pv.indexOf('Edit a.md:')
  const bIdx = pv.indexOf('Edit b.txt:')
  assert.ok(aIdx !== -1 && bIdx !== -1 && aIdx < bIdx, pv)
  assert.equal(pv.split('Edit a.md:').length - 1, 1, 'the two a.md edits are not grouped under one file header')
  const aBlock = pv.slice(aIdx, bIdx)
  assert.ok(aBlock.includes('- x1') && aBlock.includes('+ y1') && aBlock.includes('- x3') && aBlock.includes('+ y3'), aBlock)
  // the single form keeps the row 05 preview byte for byte
  const single = prompts.confirmPreview({ name: 'edit_file', args: { path: 'a.md', oldText: 'x', newText: 'y' } }, { workFolder: '/w' })
  assert.equal(single, 'Edit a.md:\n- x\n+ y')
})

/* ================= row 42 part 22: the step budget per mode ================= */

await check('C48: the step budget follows the mode: code takes maxStepsCode (default 40), every other mode keeps maxSteps (12)', async () => {
  const mod = await import('../src/shared/settings.ts')
  const D = mod.DEFAULT_SETTINGS
  assert.equal(D.maxStepsCode, 40, 'the default of maxStepsCode is not 40')
  assert.equal(D.maxSteps, 12, 'the default of maxSteps moved')
  assert.equal(mod.stepBudgetForMode('code', D), 40)
  assert.equal(mod.stepBudgetForMode('code', { ...D, maxStepsCode: 7 }), 7)
  assert.equal(mod.stepBudgetForMode('code', { ...D, maxStepsCode: 0 }), 1)
  assert.equal(mod.stepBudgetForMode('code', { ...D, maxStepsCode: 200 }), 100)
  assert.equal(mod.stepBudgetForMode('code', { maxSteps: 12 }), 40, 'a settings object without the field falls back to 40')
  for (const m of ['chat', 'docs', 'files', 'media', 'auto']) {
    assert.equal(mod.stepBudgetForMode(m, D), 12, `${m} lost the maxSteps budget`)
    assert.equal(mod.stepBudgetForMode(m, { ...D, maxStepsCode: 40 }), 12, `${m} read the code budget`)
  }
  // the normalize path: a v2 file without the field falls to 40, garbage clamps
  assert.equal(mod.normalizeSettings({}).maxStepsCode, 40)
  assert.equal(mod.normalizeSettings({ maxStepsCode: 'x' }).maxStepsCode, 40)
  assert.equal(mod.normalizeSettings({ maxStepsCode: 999 }).maxStepsCode, 100)
  assert.equal(mod.normalizeSettings({ maxStepsCode: -5 }).maxStepsCode, 1)
})

/* ============ row 42 parts 23 + 24: the prompt builder per mode ============ */

await check('C49 (row 48): the one prompt names multi-edit and the test/build run; every run asks for the Markdown answer', async () => {
  const ctx = { workFolder: null, attachedFiles: [] }
  const p = systemPrompt(ctx)
  // part 23: the edit_file line says any text file AND offers the edits form
  // (row 48: the code-mode wording is the one wording now)
  assert.ok(p.includes('any text file inside the work folder'), 'the edit_file line is missing')
  assert.ok(p.includes('"edits"'), 'the edit_file line lost the multi-edit form')
  assert.ok(p.includes('use its edits array for several changes at once'), 'the brief lost the multi-edit mention')
  assert.ok(p.includes('test or build command, run it with run_shell'), 'the brief lost the run-after-changes sentence')
  assert.ok(p.includes('read a file with read_file before editing'), 'the brief lost read-before-edit')
  assert.ok(p.includes('prefer edit_file over write_file'), 'the brief lost the edit_file preference')
  // part 24: the Markdown-answer sentence is in the one prompt
  const sentence = 'Write the final answer in Markdown: one list item per line, paths and commands in backticks'
  assert.ok(p.includes(sentence), 'the prompt lost the Markdown-answer sentence')
  // positive control: the exported tool list carries edit_file, and the same
  // search fails on a prompt copy without the sentence
  assert.ok(ALL_TOOLS.includes('edit_file'), 'the exported tool list lost edit_file')
  assert.ok(!p.replace(sentence, '').includes(sentence), 'the Markdown-answer search cannot fail')
})

/* ================= review row 48: fixes on the unified (code-mode) run ================= */

await check('R48-F1: every run lists in code mode, and the documents/images stay listed (pdf, docx, xlsx, png, jpg); other binaries do not', async () => {
  const dir = await freshDir('purr-r48f1-')
  try {
    for (const n of ['report.pdf', 'notes.docx', 'sheet.xlsx', 'shot.png', 'photo.jpg', 'app.ts']) await fs.writeFile(join(dir, n), 'x')
    await fs.writeFile(join(dir, 'tool.exe'), Buffer.from([0, 1, 2]))
    const r = await executeTool(call('list_files', {}), ctxCode(dir))
    assert.equal(r.ok, true, r.observation)
    for (const n of ['report.pdf', 'notes.docx', 'sheet.xlsx', 'shot.png', 'photo.jpg', 'app.ts']) {
      assert.ok(r.observation.includes(n), `${n} missing from the listing: ${r.observation}`)
    }
    // positive control: a binary outside the document types stays out
    assert.ok(!r.observation.includes('tool.exe'), r.observation)
    // search_code still never walks the binaries in
    const walk = await codeTools.walkTree(dir, { fileFilter: 'code', sniffFiles: false })
    assert.ok(!walk.entries.some((e) => e.rel === 'report.pdf'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

await check('R48-F3: start_process marks the checkpoint like run_shell (the undo then says the command is not reverted)', async () => {
  const dir = await freshDir('purr-r48f3-')
  const { processRegistry } = await import('../src/main/domains/agent-runtime/internal/processes.ts')
  try {
    const cp = new RunCheckpoint(dir, 'run-0000a48f-0000-4000-8000-000000000003')
    assert.equal(cp.didRunShell, false)
    const r = await executeTool(call('start_process', { command: `"${process.execPath}" -e "setInterval(function(){},1000)"` }), { ...ctxCode(dir), sessionId: 's-r48f3' }, cp)
    assert.equal(r.ok, true, r.observation)
    assert.equal(cp.didRunShell, true, 'start_process did not mark the checkpoint')
  } finally {
    processRegistry.stopSession('s-r48f3')
    await fs.rm(dir, { recursive: true, force: true })
  }
})

await check('R48-F9: start_process of a binary that does not exist fails the call instead of "started (pid -1)"', async () => {
  const dir = await freshDir('purr-r48f9-')
  const { processRegistry } = await import('../src/main/domains/agent-runtime/internal/processes.ts')
  try {
    const r = await executeTool(call('start_process', { command: 'purr-no-such-binary-r48 --dev' }), { ...ctxCode(dir), sessionId: 's-r48f9' })
    assert.equal(r.ok, false, r.observation)
    assert.match(r.observation, /could not start the command/)
    assert.ok(!/pid -1/.test(r.observation), r.observation)
  } finally {
    processRegistry.stopSession('s-r48f9')
    await fs.rm(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('CODE_TOOLS_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_CODE_TOOLS_TESTS_PASSED')
// Exit explicitly: the regex worker is terminated on every path, but a stray
// timer would keep the loop alive; every child has exited, console.log is
// synchronous, so exiting now is safe.
process.exit(0)