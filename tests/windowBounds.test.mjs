/* Guard tests for the remembered window geometry (owner 2026-12-18): the
   window reopens where it was closed. Main saves the bounds on 'close' into
   the store (main-owned, like the projects), restores them at creation and
   re-maximizes a window that was closed maximized. Source guards, like the
   rest of the repo's tests: no DOM harness, no new dependencies. Every guard
   carries a positive control: the same pattern must match a sample the test
   writes itself before it is allowed to clear the real source. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const main = at('../src/main/index.ts')
const store = at('../src/main/domains/memory/internal/store.ts')

const savesOnClose = /win\.on\('close', \(\) => \{[\s\S]*?setWindowBounds\(/
const restoresOnCreate = /const saved = restoreBounds\(\)[\s\S]{0,400}\.\.\.\(saved \?\? \{ width: 1280, height: 800 \}\)/
const remaximizes = /getWindowBounds\(\)\?\.maximized && !win\.isMaximized\(\)[^}]*win\.maximize\(\)/
const storeKeepsItMainOwned = /windowBounds: windowBoundsCache,/
const storeNormalizes = /windowBoundsCache = normalizeWindowBounds\(src\.windowBounds\)/
/* the old hard-coded size as two bare option lines must be gone */
const bareHardcodedSize = /\n\s*width: 1280,\n\s*height: 800,/

test('the window geometry is saved on close', () => {
  assert.ok(savesOnClose.test("win.on('close', () => {\n    void setWindowBounds({ x, y })\n  })"), 'control: the pattern sees a save handler')
  assert.ok(savesOnClose.test(main), 'main saves the bounds in a close handler')
})

test('the window is created at the saved geometry', () => {
  assert.ok(restoresOnCreate.test('const saved = restoreBounds()\n  const win = new BrowserWindow({\n    ...(saved ?? { width: 1280, height: 800 }),'), 'control: the pattern sees a restore spread')
  assert.ok(restoresOnCreate.test(main), 'main spreads the saved bounds into the window options')
  assert.ok(!bareHardcodedSize.test(main), 'the hard-coded 1280x800 is no longer the bare option pair')
  assert.ok(bareHardcodedSize.test('\n    width: 1280,\n    height: 800,'), 'control: the pattern sees a bare hardcoded pair')
})

test('a window closed maximized reopens maximized', () => {
  assert.ok(remaximizes.test('if (getWindowBounds()?.maximized && !win.isMaximized()) win.maximize()'), 'control: the pattern sees a re-maximize')
  assert.ok(remaximizes.test(main), 'main re-maximizes before showing')
})

test('the store keeps the geometry main-owned and normalizes it', () => {
  assert.ok(storeKeepsItMainOwned.test('  windowBounds: windowBoundsCache,'), 'control: the pattern sees the main-owned write')
  assert.ok(storeKeepsItMainOwned.test(store), 'saveState writes the cache, never a renderer payload field')
  assert.ok(storeNormalizes.test('windowBoundsCache = normalizeWindowBounds(src.windowBounds)'), 'control: the pattern sees the normalize')
  assert.ok(storeNormalizes.test(store), 'loadState normalizes the stored geometry')
})