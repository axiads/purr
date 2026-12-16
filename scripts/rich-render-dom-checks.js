/* Browser-side checks for the DOM half of richRender.ts (row 04, clauses
   R07-R10 and R13-R15). scripts/test-rich-render-dom.mjs inlines this file
   together with the type-stripped module into a hidden Electron window and
   runs it against the real Chromium DOM. This file is not a Node module:
   do not import it from the Node suites. It must never carry a literal
   closing script tag (it is inlined into an HTML page). */

const RESULTS = []
const toasts = []
const copied = []
const objectUrlBlobs = []
const revoked = []

setRichNotifier((message) => { toasts.push(message) })

const realCreateObjectURL = URL.createObjectURL.bind(URL)
const realRevokeObjectURL = URL.revokeObjectURL.bind(URL)
URL.createObjectURL = (blob) => { objectUrlBlobs.push(blob); return realCreateObjectURL(blob) }
URL.revokeObjectURL = (url) => { revoked.push(url); return realRevokeObjectURL(url) }
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: { writeText: async (text) => { copied.push(text) } },
})

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error((message ? message + ': ' : '') + 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual))
  }
}

function render(text) {
  const div = document.createElement('div')
  document.body.appendChild(div)
  renderRichInto(div, text)
  return div
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function check(name, fn) {
  try {
    await fn()
    RESULTS.push({ name, ok: true })
  } catch (error) {
    RESULTS.push({ name, ok: false, detail: String((error && error.message) || error) })
  }
  window.__RESULTS__ = RESULTS
}

const SVG_MARKUP = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect x="1" y="2" width="10" height="20" fill="red"/></svg>'
/* the script tag is built by concatenation so this file never carries the
   literal closing tag that would end the inline harness script */
const SVG_MARKUP_SCRIPT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect x="1" y="2" width="10" height="20" fill="red"/><scr' + 'ipt>alert(1)</scr' + 'ipt></svg>'
const SVG_BLOCK_OK = '```svg\n' + SVG_MARKUP + '\n```'
const SVG_BLOCK_SCRIPT = '```svg\n' + SVG_MARKUP_SCRIPT + '\n```'
const CHART_BAR = '```chart\n' + JSON.stringify({ type: 'bar', title: 'Sales', labels: ['a', 'b', 'c'], series: [{ name: 's1', values: [1, 2, 3] }] }) + '\n```'
const CHART_LINE = '```chart\n' + JSON.stringify({ type: 'line', title: 'T', labels: ['a', 'b'], series: [{ name: 's1', values: [3, 1] }] }) + '\n```'
const CHART_PIE = '```chart\n' + JSON.stringify({ type: 'pie', title: 'T', labels: ['a', 'b'], series: [{ name: 's1', values: [1, 2] }] }) + '\n```'
const CODE_TS = '```ts\nconst answer = 42\n```'

function copyButton(container) {
  const box = container.querySelector('.codebox')
  assert(box, 'no .codebox')
  // row 24: the top-right controls (Copy, and 'Open in canvas' on html
  // blocks) sit in a flex row in the wrap next to the .codebox, so they
  // stay put while the code scrolls (the badge pattern); the Copy button
  // itself and its behaviour are unchanged
  const scope = box.parentElement ?? container
  const btn = Array.from(scope.querySelectorAll('button')).find((b) => b.textContent === 'Copy')
  assert(btn, 'no Copy button')
  return btn
}

async function runAllChecks() {
  await check('R07: a benign SVG mounts as a namespaced svg element inside .summary-box with both download buttons', () => {
    const box = render(SVG_BLOCK_OK).querySelector('.summary-box')
    assert(box, 'no .summary-box for the benign svg')
    const svg = box.querySelector('svg')
    assert(svg, 'no svg element mounted')
    eq(svg.namespaceURI, 'http://www.w3.org/2000/svg', 'svg namespace')
    eq(box.querySelectorAll('.result-actions button').length, 2, 'download button count')
  })

  await check('R07: a hard-rejected SVG degrades to .codebox with no svg or script element and the raw text visible', () => {
    const div = render(SVG_BLOCK_SCRIPT)
    assert(div.querySelector('.codebox'), 'no .codebox degrade')
    eq(div.querySelectorAll('svg').length, 0, 'svg elements in the bubble')
    eq(div.querySelectorAll('script').length, 0, 'script elements in the bubble')
    assert(div.textContent.includes('alert(1)'), 'the raw markup text is visible')
  })

  await check('R07: model HTML text creates no elements (there is no innerHTML injection path)', () => {
    const div = render('<img src=x onerror="alert(1)"> <b>bold</b>')
    eq(div.querySelectorAll('img').length, 0, 'img elements')
    eq(div.querySelectorAll('b').length, 0, 'b elements from raw html')
    assert(div.textContent.includes('<img src=x'), 'the raw text stays literal')
  })

  await check('R07: only http(s) and # links become anchors with rel noopener noreferrer; javascript: stays literal', () => {
    const div = render('see [site](http://example.com), [bad](javascript:alert1) and [top](#head)')
    const anchors = div.querySelectorAll('a')
    eq(anchors.length, 2, 'anchor count')
    eq(anchors[0].getAttribute('href'), 'http://example.com', 'http href')
    eq(anchors[0].getAttribute('rel'), 'noopener noreferrer', 'rel')
    eq(anchors[0].getAttribute('target'), '_blank', 'target')
    eq(anchors[1].getAttribute('href'), '#head', 'hash href')
    assert(div.textContent.includes('javascript:alert1'), 'the javascript link stays literal text')
    eq(div.querySelectorAll('a[href^="javascript"]').length, 0, 'no javascript href')
  })

  await check('R07: bold, italic and code tokens become b, i and code elements', () => {
    const div = render('**bold** *it* `c` plain')
    assert(div.querySelector('b'), 'b element')
    assert(div.querySelector('i'), 'i element')
    assert(div.querySelector('code'), 'code element')
    eq(div.querySelector('b').textContent, 'bold', 'bold text')
    eq(div.querySelector('i').textContent, 'it', 'italic text')
    eq(div.querySelector('code').textContent, 'c', 'code text')
  })

  await check('R08: the bar chart svg has the 640x360 viewBox, one rounded-top path per value and fills from the frozen palette', () => {
    const svg = render(CHART_BAR).querySelector('svg')
    assert(svg, 'chart svg')
    eq(svg.getAttribute('viewBox'), '0 0 640 360', 'viewBox')
    // row 64: the bars are rounded-top PATHS with a data-tip hover label
    const bars = Array.from(svg.querySelectorAll('path[data-tip]'))
    assert(bars.length >= 3, 'bar paths')
    const css = getComputedStyle(document.documentElement)
    const accent = css.getPropertyValue('--accent').trim()
    assert(accent, 'the harness page carries the app CSS (--accent resolved)')
    const fills = bars.map((b) => b.getAttribute('fill'))
    eq(fills[0], accent, 'the single series paints with the frozen --accent value')
    const palette = ['--accent', '--accent-soft', '--text', '--text-2', '--text-3', '--border-2', '--warn']
      .map((name) => css.getPropertyValue(name).trim())
      .filter(Boolean)
    assert(fills.every((f) => palette.includes(f)), 'every fill is a frozen palette value')
  })

  await check('R08: the line chart renders a polyline and the pie chart renders arc paths', () => {
    const line = render(CHART_LINE).querySelector('svg')
    assert(line, 'line chart svg')
    assert(line.querySelector('polyline'), 'line polyline')
    const pie = render(CHART_PIE).querySelector('svg')
    assert(pie, 'pie chart svg')
    assert(pie.querySelectorAll('path').length >= 2, 'pie arc paths')
  })

  await check('R09: svgToPngBlob rasterizes the chart to a non-empty image/png blob at 2x scale', async () => {
    const svg = render(CHART_BAR).querySelector('svg')
    const blob = await svgToPngBlob(svg)
    eq(blob.type, 'image/png', 'blob type')
    assert(blob.size > 0, 'the blob has bytes')
    const bitmap = await createImageBitmap(blob)
    eq(bitmap.width, 1280, '2x width of the 640 viewBox')
    eq(bitmap.height, 720, '2x height of the 360 viewBox')
  })

  await check('R10: downloadBlob hands the blob to URL.createObjectURL and revokes the object URL after the click', async () => {
    objectUrlBlobs.length = 0
    revoked.length = 0
    const blob = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' })
    downloadBlob(blob, 'unit-test.svg')
    eq(objectUrlBlobs.length, 1, 'createObjectURL call count')
    eq(objectUrlBlobs[0].type, 'image/svg+xml', 'the handed-over blob type')
    await wait(30)
    eq(revoked.length, 1, 'revoke after the click')
  })

  await check('R13: the code block renders .codebox with a Copy button; clicking copies the exact text and toasts success', async () => {
    const btn = copyButton(render(CODE_TS))
    copied.length = 0
    toasts.length = 0
    btn.click()
    await wait(50)
    eq(copied.length, 1, 'writeText call count')
    eq(copied[0], 'const answer = 42', 'the exact code text')
    eq(toasts[0], 'Code copied to clipboard', 'success toast')
  })

  await check('R13: a failing clipboard write toasts the failure message', async () => {
    const btn = copyButton(render(CODE_TS))
    const original = navigator.clipboard.writeText
    navigator.clipboard.writeText = async () => { throw new Error('denied') }
    toasts.length = 0
    btn.click()
    await wait(50)
    eq(toasts[0], 'Could not copy to clipboard', 'failure toast')
    navigator.clipboard.writeText = original
  })

  await check('R14: the SVG block renders .summary-box and the chart card its own frameless toolbar, both with Download SVG and Download PNG', () => {
    const svgBox = render(SVG_BLOCK_OK).querySelector('.summary-box')
    assert(svgBox, 'summary-box')
    const svgLabels = Array.from(svgBox.querySelectorAll('.result-actions button')).map((b) => b.textContent)
    eq(svgLabels.join('|'), 'Download SVG|Download PNG', 'button labels')
    // row 64 part 1: the chart card is NOT a .summary-box (it sits directly
    // on the bubble like the frameless svg artifact wrap) but carries the
    // same download pair in its toolbar
    const chartCard = render(CHART_BAR).querySelector('[data-chart]')
    assert(chartCard, 'the chart card')
    eq(chartCard.querySelector('.summary-box'), null, 'the chart card is not a summary-box')
    const chartLabels = Array.from(chartCard.querySelectorAll('button')).map((b) => b.textContent.trim()).filter((t) => t.startsWith('Download'))
    eq(chartLabels.join('|'), 'Download SVG|Download PNG', 'chart download buttons')
  })

  await check('R10: the Download SVG and Download PNG buttons download through object URLs of the right types', async () => {
    const box = render(SVG_BLOCK_OK).querySelector('.summary-box')
    const buttons = Array.from(box.querySelectorAll('.result-actions button'))
    objectUrlBlobs.length = 0
    buttons[0].click()
    await wait(30)
    assert(objectUrlBlobs.some((b) => b.type === 'image/svg+xml'), 'the SVG button hands an image/svg+xml blob')
    buttons[1].click()
    // the rasterization chain is async; poll instead of guessing a delay
    const deadline = Date.now() + 5000
    while (!objectUrlBlobs.some((b) => b.type === 'image/png') && Date.now() < deadline) await wait(50)
    const png = objectUrlBlobs.find((b) => b.type === 'image/png')
    assert(png, 'the PNG button hands an image/png blob (toasts so far: ' + JSON.stringify(toasts) + ')')
  })

  await check('R15: a GFM table renders as table.data with headers, rows and numeric-column cells', () => {
    const div = render('| name | qty |\n| --- | ---: |\n| apple | 3 |\n| pear | 5 |')
    const table = div.querySelector('table.data')
    assert(table, 'table.data')
    eq(table.querySelectorAll('thead th').length, 2, 'header cells')
    eq(table.querySelectorAll('tbody tr').length, 2, 'body rows')
    eq(table.querySelectorAll('tbody td.num').length, 2, 'numeric column cells')
    eq(table.querySelector('tbody tr td').textContent, 'apple', 'cell text')
  })

  await check('R15: list runs render ul/ol and a single marker line stays plain text', () => {
    const ul = render('- one\n- two').querySelector('ul')
    assert(ul, 'ul')
    eq(ul.querySelectorAll('li').length, 2, 'ul items')
    const ol = render('1. one\n2. two').querySelector('ol')
    assert(ol, 'ol')
    eq(ol.querySelectorAll('li').length, 2, 'ol items')
    const single = render('- just one')
    eq(single.querySelector('ul'), null, 'a single marker line stays text')
    assert(single.textContent.includes('- just one'), 'the marker line is literal text')
  })

  // row 24 (plan §6 failure table): an artifact fence over ARTIFACT_MAX_BYTES
  // stays a code block; a normal fence is the card
  await check('R16: an over-size artifact fence renders as a .codebox, a normal one as the card', () => {
    const big = 'x'.repeat(512 * 1024 + 1)
    const bigDiv = render('```artifact html Big Page\n' + big + '\n```\n')
    assert(bigDiv.querySelector('.codebox'), 'the over-size fence must render as a .codebox')
    eq(bigDiv.querySelector('.summary-box'), null, 'no card for the over-size fence')
    eq(bigDiv.querySelector('.m-badge')?.textContent ?? '', 'artifact', 'the degraded block keeps the artifact badge')
    // positive control: one byte under the cap is the artifact block
    const smallDiv = render('```artifact html Small Page\nok\n```\n')
    // row 45 part 6 (owner fix 2026-12-15) changed what this pins: an html
    // artifact is NO LONGER a .summary-box card - the preview frame is the
    // ONE frame, with the toolbar above it (data-a-html). This environment
    // registers no inlineHtml hook, so there is no Preview/Code toggle and
    // the code frame alone sits under the toolbar - the raw fence still
    // never dumps into the bubble
    assert(smallDiv.querySelector('[data-a-html="Small Page"]'), 'a normal fence renders the html artifact block')
    eq(smallDiv.querySelector('.summary-box'), null, 'the html artifact is no longer a card')
    const cardCode = smallDiv.querySelector('[data-a-html] .codebox')
    assert(cardCode, 'the html artifact block carries the source frame')
    const hasToggle = Array.from(smallDiv.querySelectorAll('button')).some((b) => b.textContent === 'Preview')
    eq(hasToggle, false, 'no preview hook: no toggle')
    eq(getComputedStyle(cardCode).display !== 'none', true, 'no preview hook: the code frame stays visible')
  })

  // row 24 (§2.2): an ordinary html code block carries 'Open in canvas'
  // (next to Copy); other kinds do not; the click hands the block text to
  // the registered hook
  await check('R17: html code blocks carry "Open in canvas" and the click reaches the hook', () => {
    let seen = null
    setArtifactHooks({ openHtmlCode: (text) => { seen = text } })
    try {
      const htmlDiv = render('```html\n<p>hi</p>\n```\n')
      const openBtn = Array.from(htmlDiv.querySelectorAll('button')).find((b) => b.textContent === 'Open in canvas')
      assert(openBtn, 'no "Open in canvas" button on the html block')
      // the Copy button stays on the same row (the row 24 controls row)
      const copyBtn = Array.from(htmlDiv.querySelectorAll('button')).find((b) => b.textContent === 'Copy')
      assert(copyBtn, 'the Copy button must stay')
      openBtn.click()
      assert(typeof seen === 'string' && seen.includes('<p>hi</p>'), 'the hook received the block text')
      // control negativ: a non-html block has no such button
      const tsDiv = render(CODE_TS)
      const tsBtn = Array.from(tsDiv.querySelectorAll('button')).find((b) => b.textContent === 'Open in canvas')
      eq(tsBtn, undefined, 'a non-html block has no "Open in canvas"')
      assert(Array.from(tsDiv.querySelectorAll('button')).some((b) => b.textContent === 'Copy'), 'the Copy button stays on it')
    } finally {
      setArtifactHooks(null)
    }
  })

  // row 64 part 1: the chart card itself - the header, the view toggle and
  // the collapsible data table
  await check('R18 (row 64 part 1): the chart card - chart badge, title, Preview/Code, Copy, Chart data table and the canvas/download toolbar', () => {
    setArtifactHooks({ saveAs: () => {} })
    try {
      const box = render(CHART_BAR).querySelector('[data-chart]')
      assert(box, 'the chart card')
      const badge = Array.from(box.querySelectorAll('.m-badge')).find((b) => b.textContent.trim() === 'chart')
      assert(badge, 'the chart badge')
      assert(box.textContent.includes('Sales'), 'the title')
      const buttons = Array.from(box.querySelectorAll('button')).map((b) => b.textContent.trim())
      for (const want of ['Preview', 'Code', 'Copy', 'Chart data', 'Open in canvas', 'Download SVG', 'Download PNG', 'Save as']) {
        assert(buttons.includes(want), 'the card has no ' + want + ' button')
      }
      const find = (label) => Array.from(box.querySelectorAll('button')).find((b) => b.textContent.trim() === label)
      const svg = box.querySelector('svg')
      const codeBox = box.querySelector('.codebox')
      assert(svg && codeBox, 'the svg and the JSON frame')
      const codeWrap = codeBox.parentElement ?? box
      // Code shows the JSON and hides the svg; Preview is the other way round
      find('Code').click()
      eq(svg.style.display, 'none', 'Code hides the svg')
      eq(codeWrap.style.display === 'none', false, 'Code shows the JSON')
      find('Preview').click()
      eq(svg.style.display === 'none', false, 'Preview shows the svg')
      eq(codeWrap.style.display === 'none', true, 'Preview hides the JSON')
      // the collapsible Chart data table lists one row per label
      const dataBtn = find('Chart data')
      dataBtn.click()
      const table = box.querySelector('table.data')
      assert(table, 'the data table')
      const rows = Array.from(table.querySelectorAll('tbody tr'))
      eq(rows.length, 3, 'one row per label')
      eq(rows[0].querySelectorAll('td')[1].textContent.trim(), '1', 'the first value')
      dataBtn.click()
      eq(table.style.display, 'none', 'the table hides again')
    } finally {
      setArtifactHooks(null)
    }
  })

  // row 64 part 2: the 'Save as' control on the artifact cards
  await check('R19 (row 64 part 2): the svg artifact and the chart card carry Save as with the eight formats; a format click hands the content to the hook', () => {
    const saved = []
    setArtifactHooks({ saveAs: (meta, text, format, extra) => { saved.push({ title: meta.title, format, table: !!extra?.tableContent, text: String(text).slice(0, 24) }) } })
    try {
      const svgDiv = render('```artifact svg My Fig\n' + SVG_MARKUP + '\n```\n').querySelector('[data-aimg]')
      assert(svgDiv, 'the svg artifact wrap')
      const chartDiv = render(CHART_BAR).querySelector('[data-chart]')
      assert(chartDiv, 'the chart card')
      for (const box of [svgDiv, chartDiv]) {
        const btn = Array.from(box.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Save as')
        assert(btn, 'the Save as button')
        btn.click()
        const row = box.querySelector('[data-save-as-formats]')
        assert(row && row.style.display !== 'none', 'the format row opens')
        const labels = Array.from(row.querySelectorAll('button')).map((b) => b.textContent.trim())
        eq(labels.join(','), 'PDF,DOCX,XLSX,CSV,MD,TXT,HTML,JSON', 'the eight formats')
      }
      // a format click on the chart card hands the chart data as a table
      const chartBtn = Array.from(chartDiv.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Save as')
      chartBtn.click()
      const csvBtn = Array.from(chartDiv.querySelectorAll('[data-save-as-formats] button')).find((b) => b.textContent.trim() === 'CSV')
      csvBtn.click()
      eq(saved.length, 1, 'one hook call')
      eq(saved[0].format, 'csv', 'the csv format')
      eq(saved[0].title, 'Sales', 'the chart title')
      eq(saved[0].table, true, 'the chart data travels as a table')
      eq(chartDiv.querySelector('[data-save-as-formats]').style.display, 'none', 'the row closes after the click')
      // the svg artifact hands its source through
      const svgBtn = Array.from(svgDiv.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Save as')
      svgBtn.click()
      const pdfBtn = Array.from(svgDiv.querySelectorAll('[data-save-as-formats] button')).find((b) => b.textContent.trim() === 'PDF')
      pdfBtn.click()
      eq(saved.length, 2, 'the second call')
      eq(saved[1].format, 'pdf', 'the pdf format')
      eq(saved[1].title, 'My Fig', 'the artifact title')
      // the html and code artifact cards carry the same control
      const htmlDiv = render('```artifact html My Page\nok\n```\n').querySelector('[data-a-html="My Page"]')
      assert(htmlDiv, 'the html artifact card')
      const codeDiv = render('```artifact code:ts MyCode\nconst a = 1\n```\n').querySelector('[data-a-code="MyCode"]')
      assert(codeDiv, 'the code artifact card')
      for (const pair of [[htmlDiv, 'My Page'], [codeDiv, 'MyCode']]) {
        const box = pair[0]
        const title = pair[1]
        const btn = Array.from(box.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Save as')
        assert(btn, 'the Save as button on ' + title)
        btn.click()
        const mdBtn = Array.from(box.querySelectorAll('[data-save-as-formats] button')).find((b) => b.textContent.trim() === 'MD')
        assert(mdBtn, 'the MD format button on ' + title)
        mdBtn.click()
        eq(saved[saved.length - 1].title, title, 'the ' + title + ' title')
        eq(saved[saved.length - 1].format, 'md', 'the md format on ' + title)
      }
    } finally {
      setArtifactHooks(null)
    }
  })
}

runAllChecks()
  .then(() => { window.__DONE__ = true })
  .catch((error) => {
    window.__FATAL__ = String((error && error.stack) || error)
    window.__DONE__ = true
  })