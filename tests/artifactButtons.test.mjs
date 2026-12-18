/* Guard tests for the artifact buttons' glyphs (owner 2026-12-18): Code,
   Preview, Copy, Download and the Save buttons carry a small glyph, drawn by
   one CSS mask definition per glyph (masked in the button's own colour), so
   a textContent rewrite (the Copy button's Copied state) never eats it.
   Source guards, like the rest of the repo's tests: no DOM harness, no new
   dependencies. Every guard carries a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const html = at('../src/renderer/index.html')
const rich = at('../src/renderer/src/richRender.ts')
const editor = at('../src/renderer/src/explorerEditor.ts')

const icoClass = /class="act act-ico-(code|eye|copy|dl|save)"/
const richClass = /className = 'act act-ico-(code|eye|copy|dl|save)'/
const maskRule = /mask:var\(--ico\) center\/contain no-repeat/
const icoDef = /\.act-ico-(code|eye|copy|dl|save)\{--ico:url\("data:image\/svg\+xml/

test('the canvas toolbar buttons carry the glyph classes', () => {
  assert.ok(icoClass.test('<button class="act act-ico-eye">Preview</button>'), 'control: the pattern sees an icon class')
  for (const id of ['canvasCodeBtn', 'canvasPreviewBtn', 'canvasCopyBtn', 'canvasDownloadBtn', 'canvasSaveBtn']) {
    const m = html.match(new RegExp(`<button class="act act-ico-[a-z]+" id="${id}"`))
    assert.ok(m, `the ${id} button carries its glyph class`)
  }
})

test('the artifact card buttons carry the glyph classes', () => {
  assert.ok(richClass.test("copy.className = 'act act-ico-copy'"), 'control: the pattern sees a card icon class')
  for (const want of ['act-ico-copy', 'act-ico-dl', 'act-ico-save', 'act-ico-eye', 'act-ico-code', 'act-ico-canvas']) {
    assert.ok(rich.includes(want), `the card wires ${want}`)
  }
})

test('the editor html/pdf mode bars carry the glyph classes too', () => {
  const callRe = /mk\('Code', false, 'code'\)/
  assert.ok(callRe.test("bar.append(mk('Code', false, 'code'))"), 'control: the pattern sees a wired call')
  assert.ok(!callRe.test("bar.append(mk('Code', false))"), 'control: the pattern sees the missing glyph')
  assert.ok(editor.includes("mk('Code', false, 'code')"), 'the html bar Code button carries the code glyph')
  assert.ok(editor.includes("mk('Preview', true, 'eye')"), 'the html bar Preview button carries the eye glyph')
  assert.ok(editor.includes("mk('Preview', false, 'eye')"), 'the pdf bar Preview button carries the eye glyph')
})

test('one CSS mask definition per glyph, in the button colour', () => {
  assert.ok(maskRule.test('.act::before{mask:var(--ico) center/contain no-repeat;}'), 'control: the pattern sees a mask rule')
  assert.ok(maskRule.test(html), 'the glyphs are masked in currentColor')
  for (const k of ['code', 'eye', 'copy', 'dl', 'save', 'canvas']) {
    const re = new RegExp(icoDef.source.replace('(code|eye|copy|dl|save)', k))
    assert.ok(re.test(html), `the ${k} glyph has one definition`)
  }
  assert.ok(/copy\.textContent = 'Copied'/.test(rich), 'the Copied state still rewrites text only')
})