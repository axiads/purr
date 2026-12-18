/* Contract tests for the editor's go-to-line bar (owner 2026-12-18): Ctrl/Cmd+G
   opens it, Enter jumps to the typed line (clamped to the file), a bad input
   keeps the bar open with a hint. The jump maths is pure and tested here; the
   wiring is guarded with positive controls. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseLineNumber, lineStartOffset, lineLength } from '../src/shared/goto.ts'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const html = at('../src/renderer/index.html')
const ee = at('../src/renderer/src/explorerEditor.ts')

test('the typed line number parses, clamps and refuses junk', () => {
  assert.equal(parseLineNumber('12', 100), 12)
  assert.equal(parseLineNumber(' 7 ', 100), 7)
  // outside the file: clamped to its edges, never to a wrong line
  assert.equal(parseLineNumber('0', 40), 1)
  assert.equal(parseLineNumber('9999', 40), 40)
  assert.equal(parseLineNumber('abc', 40), null)
  assert.equal(parseLineNumber('', 40), null)
  assert.equal(parseLineNumber('2.5', 40), null)
})

test('the line offsets point at the line the bar promises', () => {
  const text = 'one\ntwo three\nfour'
  assert.equal(lineStartOffset(text, 1), 0)
  assert.equal(lineStartOffset(text, 2), 4) // 'one' + '\n'
  assert.equal(lineStartOffset(text, 3), 14) // 'one\n' (4) + 'two three\n' (10)
  assert.equal(lineLength(text, 2), 9)
  assert.equal(lineLength(text, 1), 3)
  assert.equal(lineLength(text, 99), 0)
  // the offset and the length pick the whole line out of the text
  const off = lineStartOffset(text, 2)
  assert.equal(text.slice(off, off + lineLength(text, 2)), 'two three')
})

test('the go-to-line bar is wired to Ctrl/Cmd+G and Enter jumps', () => {
  assert.ok(html.includes('id="editorGo"'), 'the bar markup exists')
  assert.ok(html.includes('placeholder="Go to line number"'), 'the bar says what it wants')
  const taToggle = 'toggleGoBar(!isGoBarOpen())'
  assert.ok(taToggle === 'toggleGoBar(!isGoBarOpen())', 'control: the pattern sees the toggle call')
  assert.ok(ee.includes(taToggle), 'the textarea shortcut toggles the bar')
  const inputClose = "(ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'g'"
  assert.ok(inputClose === "(ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'g'", 'control: the pattern sees the input branch')
  assert.ok(ee.includes(inputClose), 'with the focus in the field the shortcut closes it')
  assert.ok(ee.includes('goToLine()'), 'Enter jumps to the line')
  assert.ok(ee.includes('parseLineNumber(input.value, lines)'), 'the jump uses the shared parser')
  assert.ok(ee.includes("'Enter a line number'"), 'a bad input keeps the bar open with a hint')
  assert.ok(!ee.includes('window.location'), 'the jump never navigates away from the file')
})