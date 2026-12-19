/* The files a folder-less chat wrote open in the canvas (owner 2026-12-19).
   readRunFile runs for real on a temporary run folder (only a file the
   run's manifest records, contained, text, under the cap); the renderer
   wiring is checked by source guards with positive controls.
   Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

// the main sources import their siblings without an extension (the bundler
// resolves them); here a relative specifier that misses gets '.ts'
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier)) return nextResolve(specifier + '.ts', context)
      throw e
    }
  },
})

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const { readRunFile, RUN_FILE_MAX_BYTES } = await import('../src/main/domains/safety/internal/runDiff.ts')
const { undoDir } = await import('../src/main/domains/safety/internal/undoPaths.ts')

const RUN = 'run-12345678-1234-1234-1234-123456789abc'

async function runFolder(entries) {
  const root = await fs.mkdtemp(join(tmpdir(), 'purr-runfile-'))
  await fs.mkdir(undoDir(root, RUN), { recursive: true })
  await fs.writeFile(join(undoDir(root, RUN), 'manifest.json'), JSON.stringify({ version: 1, runId: RUN, createdAt: 1, entries, shellRan: false }))
  return root
}

test('a file the run created reads back as text', async () => {
  const root = await runFolder([{ op: 'create', path: 'Desktop/parfumuri/Dylan Blue.txt', sha256After: 'x' }])
  await fs.mkdir(join(root, 'Desktop/parfumuri'), { recursive: true })
  await fs.writeFile(join(root, 'Desktop/parfumuri/Dylan Blue.txt'), 'Note: bergamota\n')
  const r = await readRunFile(root, RUN, 'Desktop/parfumuri/Dylan Blue.txt')
  assert.deepEqual(r, { ok: true, text: 'Note: bergamota\n' })
})

test('only what the manifest records, never outside the run root', async () => {
  const outside = await fs.mkdtemp(join(tmpdir(), 'purr-outside-'))
  await fs.writeFile(join(outside, 'secret.txt'), 'nope')
  const root = await runFolder([
    { op: 'create', path: 'a.txt', sha256After: 'x' },
    { op: 'create', path: 'link.txt', sha256After: 'x' },
    { op: 'create', path: '../escape.txt', sha256After: 'x' },
  ])
  await fs.writeFile(join(root, 'a.txt'), 'a')
  await fs.writeFile(join(root, 'other.txt'), 'other')
  await fs.symlink(join(outside, 'secret.txt'), join(root, 'link.txt'))
  assert.equal((await readRunFile(root, RUN, 'a.txt')).ok, true, 'control: a recorded file reads')
  assert.equal((await readRunFile(root, RUN, 'other.txt')).ok, false, 'a file the run did not write is refused')
  assert.equal((await readRunFile(root, RUN, 'link.txt')).ok, false, 'a symlink out of the root is refused')
  assert.equal((await readRunFile(root, RUN, '../escape.txt')).ok, false, 'a .. path is refused')
})

test('binary and oversize files stay out of the canvas', async () => {
  const root = await runFolder([
    { op: 'create', path: 'bin.dat', sha256After: 'x' },
    { op: 'create', path: 'big.txt', sha256After: 'x' },
    { op: 'create', path: 'gone.txt', sha256After: 'x' },
  ])
  await fs.writeFile(join(root, 'bin.dat'), Buffer.from([0x50, 0, 0x51]))
  await fs.writeFile(join(root, 'big.txt'), 'x'.repeat(RUN_FILE_MAX_BYTES + 1))
  assert.match((await readRunFile(root, RUN, 'bin.dat')).error ?? '', /text files only/)
  assert.match((await readRunFile(root, RUN, 'big.txt')).error ?? '', /too large/)
  assert.match((await readRunFile(root, RUN, 'gone.txt')).error ?? '', /no longer there/)
})

test('the renderer opens written files in the canvas of a folder-less chat', () => {
  const card = at('../src/renderer/src/domains/chat/internal/runCard.ts')
  const runs = at('../src/renderer/src/domains/chat/internal/agentRuns.ts')
  const ctrl = at('../src/renderer/src/domains/canvas/internal/controller.ts')
  const main = at('../src/main/index.ts')
  const inChat = /const inChat = !!s && !s\.workFolder && fc\.tag !== 'deleted'/
  assert.ok(inChat.test("const inChat = !!s && !s.workFolder && fc.tag !== 'deleted' && x"), 'control: the pattern sees the chat gate')
  assert.ok(inChat.test(card), 'a Files changed row opens in the canvas only in a folder-less chat')
  assert.ok(/if \(!hasCanvasBlock && written\.length > 0 && state\.currentId === s\.id && !s\.workFolder\)/.test(runs), 'the run that wrote files and drew nothing opens its last file')
  assert.ok(/openRunFileInCanvas\(s\.id, ev\.runId, written\[written\.length - 1\]\.path, \{ quiet: true \}\)/.test(runs), 'the auto-open is quiet')
  assert.ok(/setCanvasExtraRows\(\(list\) =>/.test(ctrl), 'the canvas list carries the chat\'s files')
  const view = at('../src/renderer/src/domains/canvas/internal/view.ts')
  assert.ok(/const extra = projectViewId !== null \? 0 : canvasExtraRows\?\.\(list\) \?\? 0/.test(view), 'the files sit in the list above the canvas body, so an open file has the way back')
  assert.ok(/ipcMain\.handle\('agent:run-file', \(_ev, req: unknown\) => handleRunFileRequest\(req\)\)/.test(main), 'main answers the file request')
})
