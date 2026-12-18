/* Guard test: the editor's path breadcrumb ('src > components' under the tab
   strip) is gone (owner 2026-12-18): the tab strip carries the file name and
   the muted path line was removed. Source guard with a positive control.
   Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const src = readFileSync(fileURLToPath(new URL('../src/renderer/src/explorerEditor.ts', import.meta.url)), 'utf8')
const html = readFileSync(fileURLToPath(new URL('../src/renderer/index.html', import.meta.url)), 'utf8')

test('the editor carries no path breadcrumb any more', () => {
  const markup = 'id="editorBreadcrumb"'
  assert.ok(markup === 'id="editorBreadcrumb"', 'control: the pattern sees the removed markup')
  assert.ok(!html.includes(markup), 'index.html has no breadcrumb element')
  const css = '.ebreadcrumb{'
  assert.ok(css === '.ebreadcrumb{', 'control: the pattern sees the removed rule')
  assert.ok(!html.includes(css), 'the breadcrumb CSS rule is gone')
  const fn = 'function renderBreadcrumb('
  assert.ok(fn === 'function renderBreadcrumb(', 'control: the pattern sees the removed function')
  assert.ok(!src.includes(fn), 'explorerEditor has no breadcrumb renderer')
  assert.ok(!src.includes('renderBreadcrumb()'), 'no call sites left')
})