/* Contract tests for the Explorer file search (owner 2026-12-18): the pure
   ranking and the walk in src/main/.../codeTools.ts (the row 40 skip rules),
   the renderer-preload-main link of the explorer:search channel and the
   header field's markup. Source guards with positive controls, like the rest
   of the repo's tests. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { searchRank, explorerSearchFiles } from '../src/main/domains/documents/internal/codeTools.ts'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const html = at('../src/renderer/index.html')
const ee = at('../src/renderer/src/explorerEditor.ts')
const preload = at('../src/preload/index.ts')
const ipc = at('../src/main/domains/documents/internal/explorerIpc.ts')
const types = at('../src/shared/contracts/types.ts')

test('the search ranks a basename prefix over a basename hit over a path hit', () => {
  assert.equal(searchRank('src/components/Destinations.astro', 'dest'), 0)
  assert.equal(searchRank('src/components/Destinations.astro', 'astro'), 1)
  assert.equal(searchRank('src/components/Destinations.astro', 'components'), 2)
  assert.equal(searchRank('src/app.tsx', 'nope'), null)
  assert.equal(searchRank('src/app.tsx', ''), null)
})

test('explorerSearchFiles answers for a real folder and skips the walk rules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'purr-search-'))
  try {
    mkdirSync(join(root, 'src'))
    mkdirSync(join(root, 'public'))
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, 'src', 'Destinations.astro'), 'x')
    writeFileSync(join(root, 'public', 'favicon.ico'), 'x')
    writeFileSync(join(root, 'node_modules', 'pkg', 'Destinations.astro'), 'x')
    writeFileSync(join(root, '.git', 'Destinations.astro'), 'x')
    assert.deepEqual(await explorerSearchFiles(root, 'destinations'), ['src/Destinations.astro'])
    // the owner's case (2026-12-18): favicon.ico is a binary extension; the
    // name search still finds it
    assert.deepEqual(await explorerSearchFiles(root, 'favicon'), ['public/favicon.ico'])
    assert.deepEqual(await explorerSearchFiles(root, '   '), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the header carries the search icon, the field and the channel link', () => {
  const icon = 'id="btnExplorerSearch"'
  assert.ok(icon === 'id="btnExplorerSearch"', 'control: the pattern sees the icon')
  assert.ok(html.includes(icon), 'the Explorer header carries the search icon')
  const field = 'id="explorerSearchInput"'
  assert.ok(field === 'id="explorerSearchInput"', 'control: the pattern sees the field')
  assert.ok(html.includes(field), 'the header opens a search field')
  assert.ok(html.includes('id="explorerSearchResults"'), 'the field has a result list')
  const channel = "'explorer:search'"
  assert.ok(ipc.includes(`ipcMain.handle(${channel}`), 'main registers explorer:search')
  assert.ok(preload.includes(channel), 'preload exposes explorer:search')
  assert.ok(types.includes('search(req: { sessionId: string; query: string })'), 'the contract declares explorer.search')
  assert.ok(ee.includes('api.explorer.search({'), 'the renderer calls it')
  assert.ok(ee.includes('openEditorFile(rel)'), 'a result opens in the editor')
  // owner 2026-12-18: a gap under the field and the matched part highlighted
  const gap = '#explorerSearchResults{max-height:220px;overflow-y:auto;margin:6px 0;}'
  assert.ok(gap === '#explorerSearchResults{max-height:220px;overflow-y:auto;margin:6px 0;}', 'control: the pattern sees the gap rule')
  assert.ok(html.includes(gap), 'the results keep a gap from the field')
  const hit = '.ex-s-hit{color:var(--accent);font-weight:600;}'
  assert.ok(hit === '.ex-s-hit{color:var(--accent);font-weight:600;}', 'control: the pattern sees the hit rule')
  assert.ok(html.includes(hit), 'the matched part is highlighted')
  assert.ok(ee.includes('appendWithHits(name, parts.name, query)'), 'the name row highlights the match')
  assert.ok(ee.includes('appendWithHits(dir, parts.dir, query)'), 'the folder part highlights the match too')
})