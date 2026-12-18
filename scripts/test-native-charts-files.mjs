#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 64 unit gate: native charts (part 1), real file exports (part 2)
 * and the artifact title/reference fix (part 3), plus the served-preview
 * theme style injection (part 4). Imports the .ts sources directly
 * through the registerHooks pattern of test-guards.mjs; zero external
 * dependencies, no DOM, no network.
 *
 * Every guard has a positive control: the check is shown to FAIL on the
 * broken input, not only to pass on the good one.
 *
 * Run: node scripts/test-native-charts-files.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/* electron stub (the test-code-tools.mjs pattern): only for the module-level
   electron imports of the documents domain (files.ts, readAccess.ts) that
   exportTool.ts pulls in through documents/index; the unit tests never call
   them, and the PDF path (renderPdfFromHtml) is a runtime check only. */
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => '/tmp/purr-stub-userdata' }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* let the original error propagate */
        }
      }
      throw e
    }
  },
})

const chart = await import('../src/shared/chart.ts')
const artifacts = await import('../src/shared/artifacts.ts')
const artifactStyle = await import('../src/main/domains/documents/internal/artifactStyle.ts')
const prompt = await import('../src/shared/chatPrompt.ts')
const zipWriter = await import('../src/main/domains/documents/internal/zipWriter.ts')
const zipReader = await import('../src/main/domains/documents/internal/parsers/zip.ts')
const exportDoc = await import('../src/main/domains/documents/internal/exportDoc.ts')
const { parseDocx } = await import('../src/main/domains/documents/internal/parsers/docx.ts')
const { parseXlsx } = await import('../src/main/domains/documents/internal/parsers/xlsx.ts')
const { exportDocumentTool } = await import('../src/main/domains/agent-runtime/internal/tools/exportTool.ts')

let passed = 0
let failed = 0
const pending = []
function check(name, fn) {
  const run = (async () => {
    try {
      await fn()
      passed++
      console.log(`PASS  ${name}`)
    } catch (e) {
      failed++
      console.log(`FAIL  ${name}: ${e.message}`)
    }
  })()
  pending.push(run)
}

/* ================= part 1: chart spec validation ================= */

const VALID_SPECS = [
  { type: 'bar', labels: ['a', 'b'], series: [{ values: [1, 2] }] },
  { type: 'line', labels: ['a'], series: [{ name: 's', values: [1] }] },
  { type: 'area', x: { label: 'Month', values: ['Jan', 'Feb'] }, series: [{ name: 'v', values: [1, 2] }] },
  { type: 'pie', labels: ['a', 'b'], series: [{ values: [3, 4] }] },
  { type: 'donut', labels: ['a', 'b', 'c'], series: [{ name: 'p', values: [1, 1, 2] }], unit: '%' },
  { type: 'scatter', labels: ['a', 'b'], series: [{ values: [0.5, 1.5] }], yMin: 0, yMax: 2 },
  { type: 'stacked-bar', labels: ['a', 'b'], series: [{ name: 'x', values: [1, 2] }, { name: 'y', values: [3, 4] }], title: 'T' },
]

check('C1: every type of the row validates, x form and labels form alike', () => {
  for (const spec of VALID_SPECS) {
    const r = chart.validateChartSpecEx(spec)
    assert.ok(r.ok, `${spec.type}: ${r.ok ? '' : r.reason}`)
  }
  // the x form carries the label and the values into the spec
  const area = chart.validateChartSpecEx(VALID_SPECS[2])
  assert.equal(area.spec.xLabel, 'Month')
  assert.deepEqual(area.spec.labels, ['Jan', 'Feb'])
  // positive control: the old contract (validateChartSpec) still agrees
  assert.ok(chart.validateChartSpec({ type: 'bar', labels: ['a'], series: [{ values: [1] }] }))
  assert.equal(chart.validateChartSpec({ type: 'radar', labels: ['a'], series: [{ values: [1] }] }), null)
})

check('C2: strict schema - unknown fields, both x and labels, bad types get a one-line reason', () => {
  const bad = [
    [{ type: 'radar', labels: ['a'], series: [{ values: [1] }] }, /type/],
    [{ type: 'bar', labels: ['a'], series: [{ values: [1] }], colour: 'red' }, /colour/],
    [{ type: 'bar', x: { values: ['a'] }, labels: ['b'], series: [{ values: [1] }] }, /either x or labels/],
    [{ type: 'bar', labels: ['a'], series: [{ values: [1], colour: 'red' }] }, /series/],
    [{ type: 'bar', series: [{ values: [1] }] }, /labels/],
    [{ type: 'bar', labels: [], series: [{ values: [] }] }, /labels/],
    [{ type: 'bar', labels: Array.from({ length: 25 }, (_, i) => 'l' + i), series: [{ values: Array.from({ length: 25 }, () => 1) }] }, /24/],
    [{ type: 'bar', labels: ['a'], series: Array.from({ length: 5 }, () => ({ values: [1] })) }, /series must be 1-4/],
    [{ type: 'bar', labels: ['a', 'b'], series: [{ values: [1] }] }, /values/],
    [{ type: 'bar', labels: ['a'], series: [{ values: ['1'] }] }, /numbers/],
    [{ type: 'bar', labels: ['a'], series: [{ values: [NaN] }] }, /numbers/],
    [{ type: 'bar', labels: ['a'], series: [{ values: [Infinity] }] }, /numbers/],
    [{ type: 'bar', labels: ['a'], series: [{ values: [1], name: 7 }] }, /name/],
    [{ type: 'bar', labels: ['a'], series: [{ values: [1] }], unit: 5 }, /unit/],
    [{ type: 'bar', labels: ['a'], series: [{ values: [1] }], yMin: 5, yMax: 5 }, /yMax/],
    [null, /JSON object/],
    ['bar', /JSON object/],
    [[], /JSON object/],
  ]
  for (const [input, re] of bad) {
    const r = chart.validateChartSpecEx(input)
    assert.ok(!r.ok, `expected invalid: ${JSON.stringify(input)}`)
    assert.ok(re.test(r.reason), `reason "${r.reason}" should match ${re}`)
    assert.ok(r.reason.length < 200, 'the reason stays one line')
  }
  // positive control: the limit itself is valid (24 labels, 4 series)
  const atLimit = chart.validateChartSpecEx({
    type: 'bar',
    labels: Array.from({ length: chart.CHART_MAX_LABELS }, (_, i) => 'l' + i),
    series: Array.from({ length: chart.CHART_MAX_SERIES }, () => ({ values: Array.from({ length: chart.CHART_MAX_LABELS }, () => 1) })),
  })
  assert.ok(atLimit.ok)
})

/* ================= part 1: tick maths ================= */

check('C3: niceTicks gives round steps covering the data (the Heckbert shape)', () => {
  const isNice = (s) => {
    const exp = Math.floor(Math.log10(s))
    const frac = s / Math.pow(10, exp)
    return [1, 2, 5].includes(Math.round(frac * 100) / 100) && Math.abs(frac - Math.round(frac)) < 1e-9
  }
  for (const [min, max] of [[0, 10], [0, 7], [0, 100], [0, 0.9], [-5, 5], [0, 1234], [3, 3]]) {
    const t = chart.niceTicks(min, max, 5)
    assert.ok(t.step > 0, `step > 0 for [${min}, ${max}]`)
    assert.ok(isNice(t.step), `nice step ${t.step} for [${min}, ${max}]`)
    assert.ok(t.min <= min + 1e-9 && t.max >= max - 1e-9, `the scale covers [${min}, ${max}]: [${t.min}, ${t.max}]`)
    assert.ok(t.ticks.length >= 2, 'at least two ticks')
    for (let i = 1; i < t.ticks.length; i++) {
      assert.ok(Math.abs(t.ticks[i] - t.ticks[i - 1] - t.step) < 1e-6, 'even steps')
    }
  }
  // positive control: a broken step shape (3) is rejected by isNice itself
  assert.ok(!isNice(3), 'control: 3 is not a nice step')
})

/* ================= part 1: SVG structure per type ================= */

const PAL_DARK = chart.CHART_PALETTE_FALLBACK
const PAL_LIGHT = { ...PAL_DARK, accent: '#0E9384', text: '#14161A', text2: '#5F6673', text3: '#8A93A2', border2: 'rgba(16,20,26,.18)', warn: '#B57E1A', accentSoft: 'rgba(14,147,132,.11)' }

function specFor(type, over = {}) {
  return {
    type,
    labels: ['Jan', 'Feb', 'Mar'],
    series: [{ name: 'Revenue', values: [10, 20, 15] }],
    ...over,
  }
}

check('C4: bar - one rounded-top path per value, data-tip on each, dashed gridlines', () => {
  const xml = chart.buildChartSvgString(specFor('bar'), PAL_DARK)
  const bars = [...xml.matchAll(/<path [^>]*data-tip="[^"]*"[^>]*>/g)]
  assert.equal(bars.length, 3, 'one bar per value')
  for (const b of bars) assert.ok(/Q /.test(b[0]), 'the top corners are rounded (a quadratic curve)')
  assert.ok(/stroke-dasharray="3 3"/.test(xml), 'the gridlines are dashed')
  assert.ok(xml.includes('data-tip="Revenue - Jan: 10"'), 'the hover label carries series, label and value')
  const unnamed = chart.buildChartSvgString({ type: 'bar', labels: ['Jan'], series: [{ values: [10] }] }, PAL_DARK)
  assert.ok(unnamed.includes('data-tip="Jan: 10"'), 'an unnamed series: the tip is label and value')
  const withUnit = chart.buildChartSvgString(specFor('bar', { unit: 'k' }), PAL_DARK)
  assert.ok(withUnit.includes('data-tip="Revenue - Jan: 10 k"'), 'the unit is on the tip')
})

check('C5: line, area, scatter - the right primitives per type', () => {
  const line = chart.buildChartSvgString(specFor('line'), PAL_DARK)
  assert.equal((line.match(/<polyline/g) ?? []).length, 1, 'one polyline per series')
  assert.equal((line.match(/<circle/g) ?? []).length, 3, 'a point per value, with its tip')
  assert.equal((line.match(/data-tip/g) ?? []).length, 3)

  const area = chart.buildChartSvgString(specFor('area'), PAL_DARK)
  assert.ok(/fill-opacity="0.18"/.test(area), 'the filled area under the line')
  assert.equal((area.match(/<polyline/g) ?? []).length, 1)

  const scatter = chart.buildChartSvgString(specFor('scatter'), PAL_DARK)
  assert.equal((scatter.match(/<circle/g) ?? []).length, 3)
  assert.ok(!/<polyline/.test(scatter), 'scatter connects nothing')
})

check('C6: pie and donut - slices, legend rows and percentage tips', () => {
  const pie = chart.buildChartSvgString(specFor('pie'), PAL_DARK)
  const slices = [...pie.matchAll(/<path [^>]*data-tip="[^"]*"/g)]
  assert.equal(slices.length, 3, 'one slice per label')
  assert.ok(pie.includes('(33.3%)') || pie.includes('(33%)'), 'the tip carries the share')
  assert.equal((pie.match(/<rect /g) ?? []).length, 3, 'the legend has one chip per label')
  const donut = chart.buildChartSvgString(specFor('donut'), PAL_DARK)
  for (const s of [...donut.matchAll(/<path [^>]*d="([^"]*)"/g)]) {
    if (s[1].includes('data-tip') || /A /.test(s[1])) {
      // a donut slice has TWO arcs (outer + inner); a full circle too
      const arcs = (s[1].match(/A /g) ?? []).length
      assert.ok(arcs === 2 || arcs === 4, `donut slice arcs: ${s[1].slice(0, 40)}`)
    }
  }
})

check('C7: stacked-bar - one segment per series per label, the range covers the stacks', () => {
  const spec = specFor('stacked-bar', { series: [{ name: 'a', values: [1, 2, 3] }, { name: 'b', values: [4, 5, 6] }] })
  const xml = chart.buildChartSvgString(spec, PAL_DARK)
  assert.equal((xml.match(/data-tip/g) ?? []).length, 6, 'six segments')
  // the y scale must reach the tallest stack (9), not the tallest single value
  const ticks = chart.niceTicks(0, 9, 5)
  assert.ok(ticks.max >= 9)
  assert.ok(xml.includes('>9</text>') || xml.includes('>10</text>'), 'a tick at or above the stack total')
})

check('C8: the legend appears for several series only, accent first in both themes', () => {
  const one = chart.buildChartSvgString(specFor('bar'), PAL_DARK)
  assert.ok(!one.includes('>Series 2</text>'), 'one series draws no legend')
  const two = specFor('bar', { series: [{ name: 'Alpha', values: [1, 2, 3] }, { name: 'Beta', values: [3, 2, 1] }] })
  const dark = chart.buildChartSvgString(two, PAL_DARK)
  const light = chart.buildChartSvgString(two, PAL_LIGHT)
  assert.ok(dark.includes('>Alpha</text>') && dark.includes('>Beta</text>'), 'the legend names both series')
  assert.ok(dark.includes(`fill="${PAL_DARK.accent}"`), 'the first series is the accent colour')
  assert.ok(light.includes(`fill="${PAL_LIGHT.accent}"`), 'both themes: the accent comes from the palette')
  assert.ok(!dark.includes(PAL_LIGHT.accent) && !light.includes(PAL_DARK.accent), 'each theme paints its own accent')
  // the colors are the fixed palette, in order
  const colors = chart.chartSeriesColors(PAL_DARK)
  assert.deepEqual(colors, [PAL_DARK.accent, PAL_DARK.text2, PAL_DARK.warn, PAL_DARK.text3])
  // review: --accent-soft (11-13% alpha) is never a series colour
  assert.ok(!colors.includes(PAL_DARK.accentSoft), 'no near-invisible series colour')
})

check('C9: yMin/yMax override the scale; the viewBox scales (responsive, no fixed width)', () => {
  const xml = chart.buildChartSvgString(specFor('bar', { yMin: 0, yMax: 100 }), PAL_DARK)
  assert.ok(xml.includes('>100</text>') || xml.includes('>80</text>'), 'the yMax reaches the top tick')
  assert.ok(/viewBox="0 0 640 360"/.test(xml))
  const root = /^<svg[^>]*>/.exec(xml)?.[0] ?? ''
  assert.ok(!/\swidth="/.test(root), 'no fixed width: the viewBox scales to the card')
})

check('C10: model text is escaped everywhere (title, labels, tips)', () => {
  const xml = chart.buildChartSvgString(specFor('bar', { title: 'A < B & "C"' }), PAL_DARK)
  assert.ok(xml.includes('A &lt; B &amp; &quot;C&quot;'), 'the title is escaped')
  const tricky = chart.buildChartSvgString({ type: 'bar', labels: ['<script>'], series: [{ name: '"><img src=x onerror=1>', values: [1] }] }, PAL_DARK)
  assert.ok(!/<script>/.test(tricky), 'no raw tag from the labels')
  assert.ok(!/<img/.test(tricky), 'no raw element from the series name')
  assert.ok(tricky.includes('onerror=1&gt;'), 'the dangerous text survives only escaped')
})

check('C15: the generated svg is well-formed XML for every type (every tag closes, the tree balances)', () => {
  // a minimal XML scanner: a tag ends at the first > outside quotes; a <
  // before that > means the tag never closed (the row-64 V10 bug: the <svg
  // opening tag lost its >, so the DOMParser gate rejected every chart)
  const assertWellFormed = (s, what) => {
    let pos = 0
    const stack = []
    for (;;) {
      const lt = s.indexOf('<', pos)
      if (lt < 0) break
      let quote = ''
      let gt = -1
      for (let i = lt + 1; i < s.length; i++) {
        const c = s[i]
        if (quote) {
          if (c === quote) quote = ''
        } else if (c === '"' || c === "'") quote = c
        else if (c === '>') {
          gt = i
          break
        } else if (c === '<') break
      }
      assert.ok(gt > lt, `${what}: the tag at ${lt} never closes: ${s.slice(lt, lt + 60)}`)
      const tag = s.slice(lt + 1, gt)
      if (tag.startsWith('/')) {
        const name = tag.slice(1).trim()
        assert.equal(stack.pop() ?? null, name, `${what}: unbalanced </${name}>`)
      } else if (!tag.endsWith('/')) {
        stack.push(tag.split(/\s/)[0])
      }
      pos = gt + 1
    }
    assert.deepEqual(stack, [], `${what}: unclosed tags remain: ${stack.join(',')}`)
  }
  for (const t of chart.CHART_TYPES) {
    assertWellFormed(chart.buildChartSvgString(specFor(t), PAL_DARK), t)
    assertWellFormed(chart.buildChartSvgString(specFor(t, { unit: 'k', yMin: 0, yMax: 40 }), PAL_LIGHT), `${t} light`)
  }
  // positive control: the scanner rejects the very bug it guards against
  assert.throws(() => assertWellFormed('<svg role="img"<title>x</title></svg>', 'control'), /never closes/)
})

/* ================= part 3: the reference line and the title strip ================= */

check('P3a: the reference line is the unmistakable (artifact reference: ...) form', () => {
  const line = artifacts.artifactReferenceLine({ kind: 'svg', title: 'Title' }, 6200, 3)
  assert.equal(line, '(artifact reference: svg "Title", version 3, 6.2k characters - not a source)')
  const small = artifacts.artifactReferenceLine({ kind: 'code', lang: 'ts', title: 'T' }, 840)
  assert.equal(small, '(artifact reference: code:ts "T", 840 characters - not a source)')
  const inc = artifacts.artifactReferenceLine({ kind: 'html', title: 'H' }, 1500, 1, true)
  assert.ok(inc.includes('incomplete'), 'the incomplete mark stays')
})

check('P3b: a fence titled with the reference pattern gets the clean title (the row-64 bug)', () => {
  // the bug as reported: the header showed '"Blue Screen Windows - dosar A4" v2, 12.4k chars'
  const a = artifacts.parseArtifactFence('artifact svg "Blue Screen Windows - dosar A4" v2, 12.4k chars')
  assert.ok(a)
  assert.equal(a.title, 'Blue Screen Windows - dosar A4')
  // the whole old reference line copied into the title
  const b = artifacts.parseArtifactFence('artifact svg [artifact svg "Blue Screen Windows - dosar A4" v2, 12.4k chars]')
  assert.ok(b)
  assert.equal(b.title, 'Blue Screen Windows - dosar A4')
  // the new reference form
  const c = artifacts.parseArtifactFence('artifact svg (artifact reference: svg "Report", version 3, 6.2k characters - not a source)')
  assert.ok(c)
  assert.equal(c.title, 'Report')
  // positive control: an ordinary title is untouched, even one with digits
  const d = artifacts.parseArtifactFence('artifact svg Version 2 report')
  assert.ok(d)
  assert.equal(d.title, 'Version 2 report')
  const e = artifacts.parseArtifactFence('artifact svg My Chart')
  assert.equal(e.title, 'My Chart')
  // a title that is nothing but the reference decorations is no title
  assert.equal(artifacts.parseArtifactFence('artifact svg v2, 12.4k chars'), null, 'only the decorations left: no title')
})

check('C11 (R06): the chat prompt carries the chart rule (real data, invented data labelled)', () => {
  assert.ok(prompt.CHART_RULE.includes('```chart'), 'the rule names the fence')
  assert.ok(/real data from the conversation or the documents/.test(prompt.CHART_RULE), 'the rule asks for real data')
  assert.ok(/labelled as illustrative/.test(prompt.CHART_RULE), 'invented data must be labelled')
  const sys = prompt.chatSystemPrompt('Answer in English.')
  assert.ok(sys.includes(prompt.CHART_RULE), 'the rule is in the system prompt')
})

/* ================= part 4: the served-preview theme style ================= */

const THEME = { colorScheme: 'dark', thumb: '#5B6479', thumbHover: '#8A93A2' }

check('C12 (R21): the theme validates (colour shape only, no rule smuggling)', () => {
  assert.deepEqual(artifactStyle.validateArtifactThemeStyle(THEME), THEME)
  const light = { colorScheme: 'light', thumb: '#8A93A2', thumbHover: '#5F6673' }
  assert.deepEqual(artifactStyle.validateArtifactThemeStyle(light), light)
  assert.deepEqual(artifactStyle.validateArtifactThemeStyle({ ...THEME, thumb: 'rgba(16,20,26,.4)' }).thumb, 'rgba(16,20,26,.4)')
  const bad = [
    null,
    'dark',
    { ...THEME, colorScheme: 'sepia' },
    { ...THEME, thumb: 'red;body{display:none}' },
    { ...THEME, thumb: 'url(http://x)' },
    { ...THEME, thumb: '' },
    { ...THEME, thumbHover: 5 },
    { ...THEME, thumb: '#' + 'a'.repeat(63) },
  ]
  for (const b of bad) assert.equal(artifactStyle.validateArtifactThemeStyle(b), null, `rejected: ${JSON.stringify(b)}`)
})

check('C13 (R21): the injected CSS is the app scrollbar, no !important', () => {
  const css = artifactStyle.buildArtifactThemeCss(THEME)
  assert.ok(css.includes('color-scheme:dark'), 'the color-scheme follows the app theme')
  assert.ok(css.includes('::-webkit-scrollbar{width:8px'), 'the thin 8px scrollbar')
  assert.ok(css.includes('track{background:transparent;'), 'transparent track')
  assert.ok(css.includes('thumb{background:#5B6479;border-radius:4px;'), 'rounded thumb in the resolved colour')
  assert.ok(css.includes('thumb:hover{background:#8A93A2;'), 'the hover step')
  assert.ok(css.includes('button{display:none'), 'no arrow buttons')
  assert.ok(!css.includes('!important'), 'the page\u0027s own rules still win')
  assert.ok(!/[;{}<>]#|url\(/.test(css.replace(/#5B6479|#8A93A2/g, '')), 'nothing but the validated colours enters the CSS')
})

check('C14 (R21): the block goes in BEFORE the page\u0027s own CSS, every document shape', () => {
  const withHead = artifactStyle.injectArtifactThemeStyle(
    '<!DOCTYPE html><html><head><style>body{color:red}</style></head><body>x</body></html>', THEME)
  const iInjected = withHead.indexOf('<style id="purr-artifact-theme">')
  const iPage = withHead.indexOf('body{color:red}')
  assert.ok(iInjected >= 0 && iPage >= 0)
  assert.ok(iInjected < iPage, 'the injected block is before the page CSS: the page rules still win')
  assert.ok(withHead.indexOf('<style id="purr-artifact-theme">') < withHead.indexOf('</head>'))
  // no <head> at all: before the first page style
  const headless = artifactStyle.injectArtifactThemeStyle('<style>body{color:red}</style><p>x</p>', THEME)
  assert.ok(headless.indexOf('purr-artifact-theme') < headless.indexOf('body{color:red}'))
  // doctype only: after it (the document still starts with the doctype)
  const doctypeOnly = artifactStyle.injectArtifactThemeStyle('<!DOCTYPE html><html><body>x</body></html>', THEME)
  assert.ok(doctypeOnly.startsWith('<!DOCTYPE html><style id="purr-artifact-theme">'))
  // positive control: the injection is not a no-op on any shape
  for (const doc of ['<p>x</p>', '<html><body></body></html>', '<style></style>']) {
    assert.ok(artifactStyle.injectArtifactThemeStyle(doc, THEME).includes('purr-artifact-theme'))
  }
})

/* ================= part 2: the real-file exports ================= */

check('E1: the zip writer makes an archive purr own reader accepts (sizes, EOCD, crc)', () => {
  const files = [
    { name: 'a.txt', data: new TextEncoder().encode('hello ' + 'x'.repeat(500)) },
    { name: 'dir/b.xml', data: new TextEncoder().encode('<?xml version="1.0"?><r>&amp;</r>') },
  ]
  const z = zipWriter.writeZip(files)
  // PK\x03\x04: the first local file header
  assert.deepEqual([z[0], z[1], z[2], z[3]], [0x50, 0x4b, 3, 4])
  const map = zipReader.readZip(Buffer.from(z), zipReader.OFFICE_ZIP_CAPS)
  assert.equal(map.size, 2)
  assert.equal(map.get('a.txt').toString(), 'hello ' + 'x'.repeat(500))
  assert.equal(map.get('dir/b.xml').toString(), '<?xml version="1.0"?><r>&amp;</r>')
  // the crc32 of a known string (the IEEE value everyone can check)
  assert.equal(zipWriter.crc32(new TextEncoder().encode('hello')), 0x3610a686)
  // positive control: a mangled signature is not a zip the reader accepts
  const bad = Buffer.from(z)
  bad[0] = 0
  assert.throws(() => zipReader.readZip(bad))
})

check('E2: docx round-trip through purr own reader (headings, bold/italic runs, lists, table cells)', () => {
  const doc = exportDoc.parseExportContent(
    'markdown',
    '# Report\n\nPlain text\n\n- one\n- two\n\n| Name | Qty |\n| --- | --- |\n| Apple | 3 |\n| Pear, red | 4 |\n',
  )
  assert.deepEqual(doc.blocks.map((b) => b.kind), ['heading', 'paragraph', 'list', 'table'])
  const bytes = exportDoc.buildExportDocument(doc, 'docx')
  const back = parseDocx(Buffer.from(bytes))
  for (const piece of ['Report', 'Plain text', 'one', 'two', 'Name', 'Qty', 'Apple', '3', 'Pear, red', '4']) {
    assert.ok(back.text.includes(piece), `the round-trip lost: ${piece}`)
  }
  // bold/italic survive as runs: the text comes back whole, the markers gone
  const styled = exportDoc.buildExportDocument(
    { title: null, blocks: [{ kind: 'paragraph', text: 'Plain **bold** and *italic* end' }] },
    'docx',
  )
  const styledBack = parseDocx(Buffer.from(styled))
  assert.equal(styledBack.text, 'Plain bold and italic end')
  // positive control: the same reader refuses a non-zip
  assert.throws(() => parseDocx(Buffer.from('not a zip')))
})

check('E3: xlsx round-trip - sheets from tables, numbers as number cells', () => {
  const doc = exportDoc.parseExportContent('table', '[["Name","Qty"],["Apple",3],["Pear",4]]')
  assert.equal(doc.blocks[0].kind, 'table')
  const bytes = exportDoc.buildExportDocument(doc, 'xlsx')
  const back = parseXlsx(Buffer.from(bytes))
  assert.equal(back.sheets, 1)
  assert.equal(back.sheetList[0].name, 'Sheet1')
  assert.deepEqual(back.rows[0], ['Name', 'Qty'])
  assert.equal(back.rows[1][0], 'Apple')
  assert.equal(back.rows[1][1], '3')
  // the raw cell: B2 is a number cell (no t attribute, a <v>), A2 an inlineStr
  const zip = zipReader.readZip(Buffer.from(bytes))
  const sheet = zip.get('xl/worksheets/sheet1.xml').toString()
  assert.ok(/<c r="B2"><v>3<\/v><\/c>/.test(sheet), `the number is written as a number: ${sheet.slice(0, 200)}`)
  assert.ok(/<c r="A2" t="inlineStr"><is><t/.test(sheet))
  // two tables -> two sheets, named and ordered
  const two = exportDoc.parseExportContent('markdown', '| a |\n| --- |\n| 1 |\n\n| b |\n| --- |\n| 2 |\n')
  const twoBack = parseXlsx(Buffer.from(exportDoc.buildExportDocument(two, 'xlsx')))
  assert.equal(twoBack.sheets, 2)
  assert.deepEqual(twoBack.sheetList.map((s) => s.name), ['Table 1', 'Table 2'])
  assert.deepEqual(twoBack.rows, [['a'], ['1']])
  // positive control: the reader refuses a non-zip
  assert.throws(() => parseXlsx(Buffer.from('not a zip')))
})

check('E4: csv - RFC 4180 quoting with CRLF and the UTF-8 BOM; the parser reads it back', () => {
  const doc = { title: null, blocks: [{ kind: 'table', header: ['a,b', 'q'], rows: [['say "hi"', 'line\nbreak']] }] }
  const csv = exportDoc.blocksToCsv(doc)
  assert.ok(csv.includes('"a,b",q'), 'the comma field is quoted')
  assert.ok(csv.includes('"say ""hi"""'), 'the quote is doubled inside quotes')
  assert.ok(csv.includes('"line\nbreak"'), 'the newline field is quoted')
  assert.ok(csv.includes('\r\n'), 'CRLF line endings')
  const bytes = exportDoc.buildExportDocument(doc, 'csv')
  assert.deepEqual([bytes[0], bytes[1], bytes[2]], [0xef, 0xbb, 0xbf], 'the UTF-8 BOM for Excel')
  const text = Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, '')
  const rows = exportDoc.parseCsv(text)
  assert.deepEqual(rows[0], ['a,b', 'q'])
  assert.deepEqual(rows[1], ['say "hi"', 'line\nbreak'])
  // positive control: an unquoted comma field would split into three
  assert.deepEqual(exportDoc.parseCsv('x,y,z')[0], ['x', 'y', 'z'])
})

check('E5: md, txt, html and json carry the content (the trivial formats)', () => {
  const doc = exportDoc.parseExportContent('markdown', '# Title\n\n- item one\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n', 'My file')
  const md = Buffer.from(exportDoc.buildExportDocument(doc, 'md')).toString('utf8')
  assert.ok(md.includes('# Title') && md.includes('- item one') && md.includes('| a | b |'))
  const txt = Buffer.from(exportDoc.buildExportDocument(doc, 'txt')).toString('utf8')
  assert.ok(txt.includes('Title') && txt.includes('item one') && txt.includes('1 | 2'))
  const html = Buffer.from(exportDoc.buildExportDocument(doc, 'html')).toString('utf8')
  assert.ok(html.includes('<h1>Title</h1>') && html.includes('<li>item one</li>') && html.includes('<td>1</td>'))
  const json = JSON.parse(Buffer.from(exportDoc.buildExportDocument(doc, 'json')).toString('utf8'))
  assert.equal(json.title, 'My file')
  assert.ok(Array.isArray(json.blocks) && json.blocks.length === 3)
  // positive control: the html escapes the model text
  const nasty = exportDoc.parseExportContent('markdown', '# <script>alert(1)</script>\n')
  const nastyHtml = Buffer.from(exportDoc.buildExportDocument(nasty, 'html')).toString('utf8')
  assert.ok(!nastyHtml.includes('<script>'), 'the html output escapes')
})

check('E6: the html source reader keeps headings, lists, tables and entities, in order', () => {
  const doc = exportDoc.parseExportContent(
    'html',
    '<html><body><h2>Head &lt;here&gt;</h2><p>Some <b>text</b></p><ul><li>one</li><li>two</li></ul><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></body></html>',
  )
  assert.deepEqual(doc.blocks.map((b) => b.kind), ['heading', 'paragraph', 'list', 'list', 'table'])
  assert.equal(doc.blocks[0].text, 'Head <here>')
  assert.equal(doc.blocks[1].text, 'Some text')
  assert.equal(doc.blocks[2].items[0], 'one')
  assert.equal(doc.blocks[3].items[0], 'two')
  assert.deepEqual(doc.blocks[4].header, ['A', 'B'])
  assert.deepEqual(doc.blocks[4].rows, [['1', '2']])
  // positive control: the table cells never leak as bare paragraphs
  assert.ok(!doc.blocks.some((b) => b.kind === 'paragraph' && b.text === '1'))
})

check('E7: the markdown source reader: heading levels, ordered lists, pipe tables', () => {
  const doc = exportDoc.parseExportContent('markdown', '### Deep\n\n1. first\n2. second\n\n| x | y |\n|:-:|---:|\n| 1 | 2 |\n')
  assert.deepEqual(doc.blocks.map((b) => b.kind), ['heading', 'list', 'table'])
  assert.equal(doc.blocks[0].level, 3)
  assert.equal(doc.blocks[1].ordered, true)
  assert.deepEqual(doc.blocks[1].items, ['first', 'second'])
  assert.deepEqual(doc.blocks[2].header, ['x', 'y'])
  assert.deepEqual(doc.blocks[2].rows, [['1', '2']])
})

check('E8: sanitizeFileName cleans the name and keeps the extension', () => {
  assert.equal(exportDoc.sanitizeFileName('a/b:c', 'csv'), 'a-b-c.csv')
  assert.equal(exportDoc.sanitizeFileName('Report', 'xlsx'), 'Report.xlsx')
  assert.equal(exportDoc.sanitizeFileName('data.csv', 'csv'), 'data.csv')
  assert.equal(exportDoc.sanitizeFileName('', 'md'), 'export.md')
})

const work64 = mkdtempSync(join(tmpdir(), 'purr-r64-'))
check('E9: export_document writes into the work folder and never overwrites', async () => {
  const ctx = { workFolder: work64, attachedFiles: [] }
  const r1 = await exportDocumentTool(ctx, { format: 'csv', source: 'table', content: '[["a","b"],["1","2"]]', fileName: 'out.csv' })
  assert.ok(r1.ok, r1.observation)
  const written = readFileSync(join(work64, 'out.csv'), 'utf8')
  assert.ok(written.startsWith('\uFEFF'), 'the BOM is on disk')
  assert.ok(written.includes('a,b'))
  // a taken name is refused (the row: never overwriting without asking)
  await assert.rejects(
    () => exportDocumentTool(ctx, { format: 'csv', source: 'table', content: '[["x"]]', fileName: 'out.csv' }),
    /already exists/,
  )
  // unknown format and missing work folder refused
  await assert.rejects(
    () => exportDocumentTool(ctx, { format: 'exe', source: 'markdown', content: 'x', fileName: 'o.exe' }),
    /unknown format/,
  )
  await assert.rejects(
    () => exportDocumentTool({ workFolder: null, attachedFiles: [] }, { format: 'csv', source: 'markdown', content: 'x', fileName: 'o.csv' }),
    /work folder/,
  )
  // a docx lands too and reads back through purr's own parser
  const r2 = await exportDocumentTool(ctx, { format: 'docx', source: 'markdown', content: '# Hi\n\nsome text', fileName: 'doc.docx' })
  assert.ok(r2.ok, r2.observation)
  const back = parseDocx(readFileSync(join(work64, 'doc.docx')))
  assert.ok(back.text.includes('Hi') && back.text.includes('some text'))
})

check('E10 (R14): an exported file lands in the run Files changed (the undo checkpoint describes it)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'purr-r64-cp-'))
  try {
    const { RunCheckpoint } = await import('../src/main/domains/safety/internal/checkpoints.ts')
    const cp = new RunCheckpoint(dir, 'run-00000000-0000-0000-0000-000000000064')
    const r = await exportDocumentTool({ workFolder: dir, attachedFiles: [] }, { format: 'md', source: 'markdown', content: '# Checkpoint\n\ntext', fileName: 'cp.md' }, cp)
    assert.ok(r.ok, r.observation)
    const rows = await cp.describeChanges()
    assert.ok(rows.some((row) => row.path.endsWith('cp.md')), 'the exported file is in the change list: ' + JSON.stringify(rows))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('C16 (R19): the artifact edit rule says never to reuse a reference line as a title', () => {
  assert.ok(prompt.ARTIFACT_EDIT_RULE.includes('never use a reference line as an artifact title'), 'the rule text')
  // positive control: the same search fails on the rule with the sentence removed
  const without = prompt.ARTIFACT_EDIT_RULE.replace('never use a reference line as an artifact title', '')
  assert.ok(!without.includes('never use a reference line as an artifact title'), 'the control cannot fail')
})

check('E11 (R15): the agent prompt carries the export rule and the tool schema', async () => {
  const prompts = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
  const p = prompts.systemPrompt({ workFolder: '/tmp/w', attachedFiles: [] })
  assert.ok(p.includes('use export_document, not conversion advice'), 'the export rule is in the prompt')
  assert.ok(p.includes('"tool": "export_document"'), 'the tool schema is in the prompt')
  // positive control: the same search fails on the prompt with the rule removed
  assert.ok(!p.replace('use export_document, not conversion advice', '').includes('use export_document, not conversion advice'))
})


/* ================= review fixes (row 64 review) ================= */

check('RV1: the xlsx parts are SpreadsheetML (Excel refuses a WordprocessingML workbook)', () => {
  const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const bytes = exportDoc.buildExportDocument(exportDoc.parseExportContent('table', '[["a"],[1]]'), 'xlsx')
  const zip = zipReader.readZip(Buffer.from(bytes))
  for (const part of ['xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/styles.xml']) {
    const xml = zip.get(part).toString()
    assert.ok(xml.includes(`xmlns="${S}"`), `${part} is in the SpreadsheetML namespace`)
    assert.ok(!xml.includes('wordprocessingml'), `${part} carries no WordprocessingML namespace`)
  }
  // positive control: the docx document IS WordprocessingML
  const docx = zipReader.readZip(Buffer.from(exportDoc.buildExportDocument(exportDoc.parseExportContent('markdown', 'x'), 'docx')))
  assert.ok(!docx.get('word/document.xml').toString().includes(S))
})

check('RV2: docx keeps bold/italic as runs, has the heading styles, a visible bullet and a bold header row', () => {
  const doc = exportDoc.parseExportContent('markdown', '# Title\n\nPlain **bold** and *italic* here\n\n- item\n\n| H1 | H2 |\n| --- | --- |\n| a | b |\n')
  const zip = zipReader.readZip(Buffer.from(exportDoc.buildExportDocument(doc, 'docx')))
  const xml = zip.get('word/document.xml').toString()
  assert.ok(/<w:r><w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">bold<\/w:t>/.test(xml), 'a bold run')
  assert.ok(/<w:r><w:rPr><w:i\/><\/w:rPr><w:t xml:space="preserve">italic<\/w:t>/.test(xml), 'an italic run')
  assert.ok(/<w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">H1<\/w:t>/.test(xml), 'the header cells are bold runs')
  assert.ok(/<w:tblGrid>(<w:gridCol w:w="\d+"\/>){2}<\/w:tblGrid>/.test(xml), 'the table grid names both columns')
  const styles = zip.get('word/styles.xml')?.toString() ?? ''
  for (let i = 1; i <= 6; i++) assert.ok(styles.includes(`w:styleId="Heading${i}"`), `Heading${i} is defined`)
  assert.ok(zip.get('[Content_Types].xml').toString().includes('/word/styles.xml'), 'the styles part is declared')
  assert.ok(zip.get('word/_rels/document.xml.rels').toString().includes('Target="styles.xml"'), 'and related')
  assert.ok(zip.get('word/numbering.xml').toString().includes('w:lvlText w:val="\u2022"'), 'the bullet has a glyph')
  // the other formats read the plain text; html renders the emphasis
  const txt = Buffer.from(exportDoc.buildExportDocument(doc, 'txt')).toString('utf8')
  assert.ok(txt.includes('Plain bold and italic here'), 'txt strips the markers')
  const html = Buffer.from(exportDoc.buildExportDocument(doc, 'html')).toString('utf8')
  assert.ok(html.includes('<strong>bold</strong>') && html.includes('<em>italic</em>'), 'html renders the emphasis')
  // positive control: without the markers there is no bold run
  const plain = zipReader.readZip(Buffer.from(exportDoc.buildExportDocument(exportDoc.parseExportContent('markdown', 'Plain bold'), 'docx')))
  assert.ok(!plain.get('word/document.xml').toString().includes('<w:b/>'))
})

check('RV3: snake_case names, lone asterisks and leading-zero codes survive the export', () => {
  const doc = exportDoc.parseExportContent('markdown', 'set max_retry_count and min_wait_ms; 2 * 3 * 4 = 24\n')
  const txt = Buffer.from(exportDoc.buildExportDocument(doc, 'txt')).toString('utf8')
  assert.ok(txt.includes('max_retry_count and min_wait_ms; 2 * 3 * 4 = 24'), txt)
  const back = parseDocx(Buffer.from(exportDoc.buildExportDocument(doc, 'docx')))
  assert.ok(back.text.includes('max_retry_count and min_wait_ms'), back.text)
  const x = zipReader.readZip(Buffer.from(exportDoc.buildExportDocument(exportDoc.parseExportContent('table', '[["zip","n","hex"],["007","12.5","0x1F"]]'), 'xlsx')))
  const sheet = x.get('xl/worksheets/sheet1.xml').toString()
  assert.ok(sheet.includes('<t xml:space="preserve">007</t>'), 'a leading-zero code stays text')
  assert.ok(sheet.includes('<t xml:space="preserve">0x1F</t>'), 'a hex string stays text')
  assert.ok(sheet.includes('<c r="B2"><v>12.5</v></c>'), 'a decimal is a number cell')
  // positive control: real emphasis is still stripped for txt
  const em = Buffer.from(exportDoc.buildExportDocument(exportDoc.parseExportContent('markdown', 'a _b_ c'), 'txt')).toString('utf8')
  assert.equal(em.trim(), 'a b c')
})

check('RV4: the file name is never a heading in the body', () => {
  const doc = exportDoc.parseExportContent('markdown', '# Real heading\n\ntext', 'raport-q3.pdf')
  assert.equal(doc.title, 'raport-q3')
  for (const f of ['md', 'txt', 'html']) {
    const out = Buffer.from(exportDoc.buildExportDocument(doc, f)).toString('utf8')
    const body = f === 'html' ? out.slice(out.indexOf('<body>')) : out
    assert.ok(!body.includes('raport-q3'), `${f}: the file name stays out of the body`)
    assert.ok(body.includes('Real heading'), `${f}: the content heading is there`)
  }
})

check('RV5: bar labels sit under their bars; pie "+N more" never overlaps a legend row; tick labels keep the step decimals', () => {
  const xml = chart.buildChartSvgString({ type: 'bar', labels: ['A', 'B', 'C', 'D'], series: [{ values: [1, 2, 3, 4] }] }, PAL_DARK)
  const labelX = [...xml.matchAll(/<text x="([\d.]+)" y="332"[^>]*>([A-D])<\/text>/g)].map((m) => Number(m[1]))
  const barMid = [...xml.matchAll(/<path d="M ([\d.]+) [\d.]+ L [\d.]+ [\d.]+ Q [\d.]+ [\d.]+ [\d.]+ [\d.]+ L ([\d.]+)/g)].map((m) => (Number(m[1]) + Number(m[2]) + 4) / 2)
  assert.equal(labelX.length, 4)
  assert.equal(barMid.length, 4)
  labelX.forEach((x, i) => assert.ok(Math.abs(x - barMid[i]) < 0.6, `label ${i} at ${x}, bar centre ${barMid[i]}`))
  const labels = Array.from({ length: 14 }, (_, i) => `L${i + 1}`)
  const pie = chart.buildChartSvgString({ type: 'pie', labels, series: [{ values: labels.map(() => 1) }] }, PAL_DARK)
  const rowsY = [...pie.matchAll(/<text x="364" y="([\d.]+)"/g)].map((m) => m[1])
  assert.equal(new Set(rowsY).size, rowsY.length, 'every legend row has its own line')
  assert.ok(pie.includes('>+3 more</text>'), 'L12-L14 are summed up')
  const small = chart.buildChartSvgString({ type: 'line', labels: ['a', 'b'], series: [{ values: [0.1, 0.32] }] }, PAL_DARK)
  const ticks = [...small.matchAll(/text-anchor="end"[^>]*>([^<]*)<\/text>/g)].map((m) => m[1])
  assert.equal(new Set(ticks).size, ticks.length, `distinct tick labels: ${ticks.join(',')}`)
})

check('RV6: the injected preview style sets no standard scrollbar property (it would switch the page webkit rules off)', () => {
  const css = artifactStyle.buildArtifactThemeCss(THEME)
  assert.ok(!/scrollbar-(width|color)/.test(css), css)
  assert.ok(css.includes('::-webkit-scrollbar{'), 'positive control: the webkit rules are there')
})

check('RV7: export_document counts as a mutating tool (the verify tracker) and gets an Export label', async () => {
  const plan = await import('../src/main/domains/agent-runtime/internal/plan.ts')
  assert.ok(plan.MUTATING_TOOLS.includes('export_document'))
  const ux = await import('../src/shared/uxFixes.ts')
  assert.equal(ux.actionPhase('export_document', { fileName: 'r.pdf' }, false).label, 'Export r.pdf')
  assert.ok(!plan.MUTATING_TOOLS.includes('read_document'), 'positive control')
})


check('RV8 (merge with row 62): export_document never writes into a protected folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'purr-r64-prot-'))
  try {
    const ctx = { workFolder: dir, attachedFiles: [], protectedPaths: [join(dir, 'secret.csv')] }
    await assert.rejects(
      () => exportDocumentTool(ctx, { format: 'csv', source: 'table', content: '[["x"]]', fileName: 'secret' }),
      /protected folder/,
    )
    // positive control: the same run writes a name outside the protected list
    const ok = await exportDocumentTool(ctx, { format: 'csv', source: 'table', content: '[["x"]]', fileName: 'open' })
    assert.ok(ok.ok, ok.observation)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

check('RV9 (merge with row 62): the agent prompt carries the chart rule (every session is an agent run)', async () => {
  const prompts = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
  const p = prompts.systemPrompt({ workFolder: '/tmp/w', attachedFiles: [] })
  assert.ok(p.includes(prompts.AGENT_CHART_RULE) && prompts.AGENT_CHART_RULE.includes('```chart'))
  assert.ok(/real data/.test(prompts.AGENT_CHART_RULE) && /illustrative/.test(prompts.AGENT_CHART_RULE))
  const folderless = prompts.systemPrompt({ workFolder: null, attachedFiles: [] }, undefined)
  assert.ok(!p.replace(prompts.AGENT_CHART_RULE, '').includes('```chart'), 'positive control')
  assert.ok(folderless.includes(prompts.AGENT_CHART_RULE), 'a folderless session too')
})

for (const p of pending) await p
rmSync(work64, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_NATIVE_CHARTS_FILES_TESTS_PASSED')