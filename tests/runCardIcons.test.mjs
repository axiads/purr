/* Guard test for the run card's glyphs (owner 2026-12-18): the 'Undo
   changes' button on the Files changed block carries the undo glyph, drawn
   by one CSS mask definition like the artifact buttons'. Source guard with
   a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const runCard = at('../src/renderer/src/domains/chat/internal/runCard.ts')
const html = at('../src/renderer/index.html')

test('the Undo changes button carries the undo glyph class', () => {
  const wired = /undoBtn\.className = 'act act-ico-undo'/
  assert.ok(wired.test("undoBtn.className = 'act act-ico-undo'"), 'control: the pattern sees a wired button')
  assert.ok(!wired.test("undoBtn.className = 'act'"), 'control: the pattern sees the missing glyph')
  assert.ok(wired.test(runCard), 'runCard wires the undo glyph class')
})

test('the undo glyph has one CSS mask definition, in the button colour', () => {
  const def = /\.act-ico-undo\{--ico:url\("data:image\/svg\+xml/
  assert.ok(def.test('.act-ico-undo{--ico:url("data:image/svg+xml,<svg'), 'control: the pattern sees a definition')
  assert.ok(def.test(html), 'index.html defines the undo glyph once')
  assert.ok(/act\.act-ico-undo::before/.test(html), 'the undo button gets the masked ::before')
})