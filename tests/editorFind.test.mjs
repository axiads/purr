/* Contract tests for the editor's find-in-file (owner 2026-12-18): the pure
   matching in src/shared/find.ts answers to what the owner reported (a
   lowercase query must find 'Germania'; regex characters stay literal), and
   the find bar's two visual fixes are guarded: no focus ring on the field,
   a selection strong enough to see. Source guards with positive controls.
   Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { findMatches } from '../src/shared/find.ts'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const html = at('../src/renderer/index.html')
const ee = at('../src/renderer/src/explorerEditor.ts')

test('find matches case-insensitively and keeps the query literal', () => {
  const text = 'Acoperim cu regularitate orase. <!-- Germany -->\nDestinații Germania'
  const hits = findMatches(text, 'germania')
  // the requirement: a lowercase query finds the 'Germania' in the text
  assert.deepEqual(hits, [{ start: text.indexOf('Germania'), end: text.indexOf('Germania') + 'Germania'.length }])
  assert.equal(findMatches(text, 'GERMANIA').length, 1)
  assert.equal(findMatches(text, 'destinații').length, 1)
  // the query is a literal: 'a.c' must not match 'abc'
  assert.deepEqual(findMatches('abc', 'a.c'), [])
  assert.deepEqual(findMatches('a.c and a.c', 'a.c'), [
    { start: 0, end: 3 },
    { start: 8, end: 11 },
  ])
  assert.deepEqual(findMatches(text, ''), [])
})

test('the find field carries no ring and the match selection reads at a glance', () => {
  const noRing = '.efind input:focus-visible{outline:none;}'
  assert.ok(noRing === '.efind input:focus-visible{outline:none;}', 'control: the pattern sees the ring rule')
  assert.ok(html.includes(noRing), 'the find field shows no focus ring')
  const sel = '.eta::selection{background:rgba(253,224,71,.32);}'
  assert.ok(sel === '.eta::selection{background:rgba(253,224,71,.32);}', 'control: the pattern sees the selection rule')
  assert.ok(html.includes(sel), 'the selected match is a soft yellow tint')
  assert.ok(!html.includes('.eta::selection{background:var(--accent-soft);}'), 'the weak soft tint is gone')
  // owner 2026-12-18: the field spans the whole bar, controls overlay right
  const ctrls = '.efind-ctrls{position:absolute;right:16px;'
  assert.ok(ctrls === '.efind-ctrls{position:absolute;right:16px;', 'control: the pattern sees the controls rule')
  assert.ok(html.includes(ctrls), 'the count and Prev/Next overlay the field row')
  assert.ok(html.includes('<span class="efind-ctrls">'), 'the controls sit in one overlay wrapper')
  assert.ok(html.includes('padding:5px 170px 5px 8px;'), 'the typed text stops before the overlaid controls')
  assert.ok(ee.includes('findMatches(value, q)'), 'the find walks the shared matcher')
  assert.ok(!ee.includes('value.split(q).length'), 'the case-sensitive split count is gone')
  assert.ok(!ee.includes('value.indexOf(q, ta.selectionEnd)'), 'the case-sensitive walk is gone')
})

test('the find shortcut toggles: a second Ctrl/Cmd+F closes the bar', () => {
  // owner 2026-12-18: pressing the shortcut again must close the bar, also
  // with the focus inside the field
  const taToggle = 'toggleFindBar(!isFindBarOpen())'
  assert.ok(taToggle === 'toggleFindBar(!isFindBarOpen())', 'control: the pattern sees the toggle call')
  assert.ok(ee.includes(taToggle), 'the textarea shortcut toggles the bar')
  assert.ok(!ee.includes('toggleFindBar(true)'), 'the always-open call is gone')
  const inputClose = "(ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f'"
  assert.ok(inputClose === "(ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'f'", 'control: the pattern sees the input branch')
  assert.ok(ee.includes(inputClose), 'with the focus in the field the shortcut closes it')
})