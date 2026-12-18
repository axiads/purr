/* Guard tests for the right panel's glyphs (owner 2026-12-18): the Explorer
   and Trajectory tabs and the Choose-folder buttons carry an icon, drawn by
   the repo's own icon module in the button's colour. Source guards, like the
   rest of the repo's tests: no DOM harness, no new dependencies. Every guard
   carries a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const icons = at('../src/renderer/src/fileIcons.ts')
const traj = at('../src/renderer/src/domains/chat/internal/trajectory.ts')
const explorer = at('../src/renderer/src/explorerEditor.ts')
const html = at('../src/renderer/index.html')

const tabGlyphs = /glyphs[^=]*= \{[\s\S]*?explorer: plainIconSvg\(folderIcon\(false\), 13\),[\s\S]*?trajectory: plainIconSvg\(\{ family: 'route'/
const routeFamily = /case 'route':/
const plainExport = /export function plainIconSvg\(icon: FileIcon, size = 14\): string/
const chooseGlyph = /#btnExplorerChoose'\)[\s\S]{0,200}?plainIconSvg\(folderIcon\(true\), 12\)/
const rechooseGlyph = /btn\.innerHTML = plainIconSvg\(folderIcon\(true\), 12\) \+ 'Choose folder'/
const tabFlex = /\.r-tab\{[^}]*display:inline-flex[^}]*gap:5px[^}]*\}/

test('the icon module draws a route glyph and a currentColor variant', () => {
  assert.ok(routeFamily.test("case 'route':"), 'control: the pattern sees the route case')
  assert.ok(routeFamily.test(icons), 'fileIcons draws the trajectory path glyph')
  assert.ok(plainExport.test('export function plainIconSvg(icon: FileIcon, size = 14): string'), 'control: the pattern sees the export')
  assert.ok(plainExport.test(icons), 'fileIcons exports the currentColor variant')
})

test('both right panel tabs get their glyph', () => {
  assert.ok(tabGlyphs.test("const glyphs = {\n  explorer: plainIconSvg(folderIcon(false), 13),\n  trajectory: plainIconSvg({ family: 'route', colorVar: '--accent' }, 13),\n}"), 'control: the pattern sees both tab glyphs')
  assert.ok(tabGlyphs.test(traj), 'initTrajectory prefixes each tab with its icon')
})

test('the Choose-folder buttons get the open-folder glyph', () => {
  assert.ok(chooseGlyph.test("const chooseBtn = $('#btnExplorerChoose')\n  chooseBtn.innerHTML = plainIconSvg(folderIcon(true), 12)"), 'control: the pattern sees the empty state glyph')
  assert.ok(chooseGlyph.test(explorer), 'the empty state button carries the glyph')
  assert.ok(rechooseGlyph.test("btn.innerHTML = plainIconSvg(folderIcon(true), 12) + 'Choose folder'"), 'control: the pattern sees the re-choose glyph')
  assert.ok(rechooseGlyph.test(explorer), 'the refused-folder button carries the glyph')
})

test('the tab and button styles line the glyph up with the label', () => {
  assert.ok(tabFlex.test('.r-tab{display:inline-flex;gap:5px;}'), 'control: the pattern sees flex tab styles')
  assert.ok(tabFlex.test(html), 'the tab rule is an inline flex row with a gap')
})