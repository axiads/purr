/* Guard test for the editor zone's delimitation (owner 2026-12-18): the
   editor slab inside the card is separated by tone (the shell's own
   background token), never by a border. Source guard with a positive
   control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const html = readFileSync(fileURLToPath(new URL('../src/renderer/index.html', import.meta.url)), 'utf8')
const editorSrc = readFileSync(fileURLToPath(new URL('../src/renderer/src/explorerEditor.ts', import.meta.url)), 'utf8')

/** The preview frame's inline style line, as the source writes it. */
function editorFrameStyle() {
  const m = editorSrc.match(/id = 'editorHtmlFrame'[\s\S]*?cssText = '([^']+)'/)
  return m ? m[1] : ''
}

test('the html preview frame carries no border either', () => {
  const frameLine = editorFrameStyle()
  assert.ok(/border:0;border-radius:8px/.test(frameLine), 'control+real: the frame style reads without a border line')
  assert.ok(!/border:1px solid/.test(frameLine), 'the preview frame style adds no border')
})

test('the editor zone carries a tone, not a border', () => {
  const rule = /#editorSection\{background:var\(--bg-side\);\}/
  assert.ok(rule.test('#editorSection{background:var(--bg-side);}'), 'control: the pattern sees the tone rule')
  assert.ok(rule.test(html), 'the editor zone takes the shell tone')
  const own = html.match(/#editorSection\{[^}]*\}/)
  assert.ok(own && !/border(?!-top-left-radius)/.test(own[0]), 'the rule adds no border line')
})

test('the slab runs to the bottom, the code box rounds its top-left, the strip gaps', () => {
  const rule = html.match(/#editorSection\{padding-top:0;padding-bottom:0;\}/)
  assert.ok(rule, 'control+real: the slab rule reads with bottom zero')
  assert.ok(!/#editorSection\{[^}]*border-top-left-radius/.test(html), 'the slab itself carries no round')
  assert.ok(!/\.eeditor\{[^}]*border-top-left-radius/.test(html), 'the code box stays square')
  const strip = html.match(/\.etab-strip\{display:flex;align-items:stretch;gap:0;padding:0 0 0 16px;margin:0 -16px 8px;\}/)
  assert.ok(strip, 'the tab strip keeps its left gap (aligned with the code box) and the 8px gap under it')
})

test('the Code/Preview pair floats over the code, top right', () => {
  const editor = readFileSync(fileURLToPath(new URL('../src/renderer/src/explorerEditor.ts', import.meta.url)), 'utf8')
  const float = /position:absolute;top:10px;right:14px;z-index:3/
  assert.ok(float.test("x.style.cssText = 'position:absolute;top:10px;right:14px;z-index:3;..."), 'control: the pattern sees a floating bar')
  assert.ok(float.test(editor), 'the mode bar floats over the code area')
  assert.ok(/#editorBody\{position:relative;\}/.test(html), 'the body anchors the float')
})