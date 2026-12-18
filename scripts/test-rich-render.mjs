#!/usr/bin/env node
/**
 * Unit testele pentru jumatatea pura din richRender.ts (plan §4.2, R1-R8;
 * README row 04). Importa modulul direct prin type stripping-ul Node 24 +
 * hook-ul de rezolvare .ts (stilul test-guards.mjs). Fara DOM, fara
 * dependinte externe: daca orice cod de nivel-al-modulului sau din
 * jumatatea pura ar atinge DOM-ul, importul/esecul de mai jos ar pica.
 *
 * Fiecare control negativ vine cu un control pozitiv: se dovedeste ca
 * verificarea EȘUEAZA pe intrarea rea, nu doar ca trece pe cea buna
 * (sanitizeSvg null pe <script> vs. benign care supravietuieste etc.).
 *
 * Rulare: node scripts/test-rich-render.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { rendererMainSource } from './renderer-source.mjs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* lasă eroarea originală să propagate */
        }
      }
      throw e
    }
  },
})

const {
  parseRichBlocks, hasRichBlocks, parseGfmTable, validateChartSpec, sanitizeSvg, parseInline,
  parseTextLayout, cleanTeX, splitStreamingBlocks,
  CHART_MAX_LABELS, CHART_MAX_SERIES,
} = await import('../src/renderer/src/richRender.ts')

const { fileURLToPath } = await import('node:url')
const scriptDir = fileURLToPath(new URL('.', import.meta.url))
let passed = 0
let failed = 0
const pending = []
function check(name, fn) {
  try {
    const r = fn()
    if (r && typeof r.then === 'function') {
      // async checks are collected and awaited before the summary below
      pending.push(r.then(
        () => { passed++; console.log(`PASS  ${name}`) },
        (e) => { failed++; console.log(`FAIL  ${name}: ${e.message}`) },
      ))
      return
    }
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

/* ---------------- R1: parseRichBlocks kinds and order ---------------- */

check('R1: parseRichBlocks splits svg/chart/code/table/text into the right kinds and order', () => {
  const mixed = [
    'Intro.',
    '',
    '```svg',
    '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>',
    '```',
    '',
    '```chart',
    '{"type":"line","labels":["a","b"],"series":[{"values":[1,2]}]}',
    '```',
    '',
    '```ts',
    'const x = 1',
    '```',
    '',
    '| A | B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    'Outro.',
  ].join('\n')
  const blocks = parseRichBlocks(mixed)
  assert.deepEqual(blocks.map((b) => b.kind), ['text', 'svg', 'chart', 'code', 'table', 'text'])
  assert.ok(blocks[1].markup.includes('<rect'))
  assert.equal(blocks[2].spec.type, 'line')
  assert.equal(blocks[3].lang, 'ts')
  assert.equal(blocks[3].text, 'const x = 1')
  assert.deepEqual(blocks[4].columns, ['A', 'B'])
  assert.deepEqual(blocks[4].rows, [['1', '2']])
  assert.equal(blocks[5].text, 'Outro.')
  assert.equal(blocks[0].text, 'Intro.')
})

check('R1: hasRichBlocks is false for plain answers, true for real blocks', () => {
  assert.equal(hasRichBlocks(''), false)
  assert.equal(hasRichBlocks('Just a plain answer, **no blocks** here.'), false)
  assert.equal(hasRichBlocks('- one\n- two'), true)
  assert.equal(hasRichBlocks('```ts\nlet x = 1\n```'), true)
  assert.equal(hasRichBlocks('| A |\n| --- |\n| 1 |'), true)
})

/* ---------------- R2: unclosed fence degrades ---------------- */

check('R2: an unclosed ```svg fence stays plain text (no svg block)', () => {
  const blocks = parseRichBlocks('text\n```svg\n<svg><rect width="5" height="5"/></svg>')
  assert.ok(blocks.length >= 1)
  assert.ok(blocks.every((b) => b.kind === 'text'))
  assert.ok(blocks[0].text.includes('```svg'))
  assert.ok(blocks[0].text.includes('<svg>'))
})

check('R2 positive control: the same fence WITH a closing line yields the svg block', () => {
  const blocks = parseRichBlocks('text\n```svg\n<svg><rect width="5" height="5"/></svg>\n```')
  assert.ok(blocks.some((b) => b.kind === 'svg'))
  assert.ok(!blocks.some((b) => b.kind === 'text' && b.text.includes('```svg')))
})

check('R2: a hard-rejected SVG degrades the block to a code block with the raw text', () => {
  const blocks = parseRichBlocks('```svg\n<svg><script>alert(1)</script></svg>\n```')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].kind, 'code')
  assert.equal(blocks[0].lang, 'svg')
  assert.ok(blocks[0].text.includes('alert(1)'))
})

/* ---------------- R3: validateChartSpec positive ---------------- */

check('R3: a valid bar/line/pie spec validates', () => {
  const spec = validateChartSpec({ type: 'bar', labels: ['a', 'b'], series: [{ values: [1, 2] }] })
  assert.ok(spec)
  assert.equal(spec.type, 'bar')
  assert.deepEqual(spec.labels, ['a', 'b'])
  assert.equal(spec.series[0].values.length, 2)
  assert.ok(validateChartSpec({ type: 'line', labels: ['a'], series: [{ values: [1] }] }))
  const pie = validateChartSpec({ type: 'pie', labels: ['a', 'b'], series: [{ name: 's', values: [1, 2] }] })
  assert.ok(pie)
  assert.equal(pie.type, 'pie')
  assert.equal(pie.series[0].name, 's')
  const titled = validateChartSpec({ type: 'bar', title: ' Q3 ', labels: ['a'], series: [{ values: [1] }] })
  assert.equal(titled.title, 'Q3')
})

/* ---------------- R4: validateChartSpec negative controls ---------------- */

check('R4: radar type, missing labels, misaligned series, NaN/Infinity/string values -> null', () => {
  assert.equal(validateChartSpec({ type: 'radar', labels: ['a'], series: [{ values: [1] }] }), null)
  assert.equal(validateChartSpec({ type: 'bar', series: [{ values: [1] }] }), null) // labels missing
  assert.equal(validateChartSpec({ type: 'bar', labels: ['a', 'b'], series: [{ values: [1] }] }), null) // mai scurta
  assert.equal(validateChartSpec({ type: 'bar', labels: ['a'], series: [{ values: [1, 2] }] }), null) // mai lunga
  assert.equal(validateChartSpec({ type: 'bar', labels: ['a'], series: [{ values: [NaN] }] }), null)
  assert.equal(validateChartSpec({ type: 'bar', labels: ['a'], series: [{ values: [Infinity] }] }), null)
  assert.equal(validateChartSpec({ type: 'bar', labels: ['a'], series: [{ values: ['1'] }] }), null)
  assert.equal(validateChartSpec({ type: 'bar', labels: [], series: [{ values: [] }] }), null)
})

check('R4: limits held - >24 labels, >4 series, non-object input -> null (positive: the limit itself)', () => {
  const manyLabels = Array.from({ length: CHART_MAX_LABELS + 1 }, (_, i) => 'l' + i)
  assert.equal(validateChartSpec({ type: 'bar', labels: manyLabels, series: [{ values: manyLabels.map(() => 1) }] }), null)
  const atLimit = validateChartSpec({
    type: 'bar',
    labels: Array.from({ length: CHART_MAX_LABELS }, (_, i) => 'l' + i),
    series: [{ values: Array.from({ length: CHART_MAX_LABELS }, () => 1) }],
  })
  assert.ok(atLimit) // exact la limita: valid
  const fiveSeries = Array.from({ length: CHART_MAX_SERIES + 1 }, () => ({ values: [1] }))
  assert.equal(validateChartSpec({ type: 'bar', labels: ['a'], series: fiveSeries }), null)
  assert.equal(validateChartSpec(null), null)
  assert.equal(validateChartSpec('bar'), null)
  assert.equal(validateChartSpec([]), null)
  // exact la limita: 4 series valide
  const four = validateChartSpec({ type: 'bar', labels: ['a'], series: [{ values: [1] }, { values: [2] }, { values: [3] }, { values: [4] }] })
  assert.ok(four)
})

check('R4: invalid chart JSON becomes a chart-invalid card (raw kept, one-line reason), valid stays a chart', () => {
  // row 64 part 1: an invalid spec is a card of its own (the JSON plus the
  // one-line reason), never a raw failure and no longer a silent code-block
  // degrade; the positive control is the valid spec next to it
  const badJson = parseRichBlocks('```chart\n{"type":\n```')
  assert.equal(badJson[0].kind, 'chart-invalid')
  assert.ok(badJson[0].raw.includes('{"type":'))
  assert.ok(badJson[0].reason.length > 0 && badJson[0].reason.length < 200, 'a one-line reason')
  const badSpec = parseRichBlocks('```chart\n{"type":"radar","labels":["a"],"series":[{"values":[1]}]}\n```')
  assert.equal(badSpec[0].kind, 'chart-invalid')
  assert.ok(/type/.test(badSpec[0].reason), `the reason names the bad field: ${badSpec[0].reason}`)
  const ok = parseRichBlocks('```chart\n{"type":"bar","labels":["a"],"series":[{"values":[1]}]}\n```')
  assert.equal(ok[0].kind, 'chart')
  assert.equal(ok[0].spec.type, 'bar')
  assert.ok(ok[0].raw.includes('"bar"'), 'the card keeps the raw JSON for its Code view')
})

/* ---------------- R5: sanitizeSvg positive ---------------- */

check('R5: a benign svg survives with its geometry/presentation attributes', () => {
  const benign = '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="80" height="40" fill="#2DD4BF"/><path d="M10 90 L190 90" stroke="#8A93A2"/></svg>'
  const out = sanitizeSvg(benign)
  assert.ok(out)
  assert.ok(out.includes('<rect'))
  assert.ok(out.includes('x="10"'))
  assert.ok(out.includes('y="10"'))
  assert.ok(out.includes('width="80"'))
  assert.ok(out.includes('fill="#2DD4BF"'))
  assert.ok(out.includes('<path'))
  assert.ok(out.includes('d="M10 90 L190 90"'))
  assert.ok(out.includes('stroke="#8A93A2"'))
  assert.ok(out.includes('viewBox="0 0 200 100"')) // canonica SVG, nu lowercase
})

check('R5: clippath/mask allowed, local #id refs kept, entities round-trip once', () => {
  const grad = sanitizeSvg('<svg><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs><rect width="5" height="5" fill="url(#g)"/></svg>')
  assert.ok(grad)
  assert.ok(grad.includes('id="purr-svg-g"') && grad.includes('url(#purr-svg-g)'), grad)
  assert.ok(grad.includes('<linearGradient'))
  const use = sanitizeSvg('<svg><rect id="r" width="5" height="5"/><use href="#r"/></svg>')
  assert.ok(use)
  assert.ok(use.includes('id="purr-svg-r"') && use.includes('href="#purr-svg-r"'), use)
  const clip = sanitizeSvg('<svg><clipPath id="c"><rect width="5" height="5"/></clipPath><mask id="m"><rect width="5" height="5"/></mask></svg>')
  assert.ok(clip)
  assert.ok(clip.includes('<clipPath'))
  assert.ok(clip.includes('<mask'))
  // entitati: '&amp;' si '&' brut ies ambele ca &amp; (nu dublu-escaped)
  assert.ok(sanitizeSvg('<svg><text>Tom &amp; Jerry</text></svg>').includes('Tom &amp; Jerry'))
  assert.ok(sanitizeSvg('<svg><text>Tom & Jerry</text></svg>').includes('Tom &amp; Jerry'))
})

check('R5: ids and local refs are namespaced, so svg markup cannot shadow the app element ids (review-1 F1)', () => {
  const out = sanitizeSvg('<svg><rect id="composerInput" width="5" height="5"/><g id=" toasts "><use href="#composerInput"/></g><rect fill="url(\'#toasts\')" mask="url( #m)"/></svg>')
  assert.ok(out, 'benign markup survives')
  // control negativ: niciun id al aplicatiei nu supravietuieste nescimbat
  assert.ok(!/id="(composerInput|toasts)"/.test(out), out)
  assert.ok(out.includes('id="purr-svg-composerInput"') && out.includes('id="purr-svg-toasts"'), out)
  // referintele locale urmeaza id-urile prefixate (semantica pastrata)
  assert.ok(out.includes('href="#purr-svg-composerInput"'), out)
  assert.ok(out.includes("url('#purr-svg-toasts')") && out.includes('url(#purr-svg-m)'), out)
})

/* ---------------- R6: sanitizeSvg negative controls ---------------- */

check('R6: hard-rejected tags make the WHOLE markup return null (script/foreignObject/iframe/object/embed)', () => {
  assert.equal(sanitizeSvg('<svg><script>alert(1)</script></svg>'), null)
  assert.equal(sanitizeSvg('<svg><foreignObject><b xmlns="http://www.w3.org/1999/xhtml">x</b></foreignObject></svg>'), null)
  assert.equal(sanitizeSvg('<svg><iframe src="http://evil"></iframe></svg>'), null)
  assert.equal(sanitizeSvg('<svg><object data="x"></object></svg>'), null)
  assert.equal(sanitizeSvg('<svg><embed src="x"/></svg>'), null)
  assert.equal(sanitizeSvg('<svg><SCRIPT>alert(1)</SCRIPT></svg>'), null) // case-insensitiv
  // control pozitiv: fara tag-ul interzis, markup-ul benign trece (R5)
  assert.ok(sanitizeSvg('<svg><rect width="5" height="5"/></svg>'))
})

check('R6: on* and style attributes are dropped, the rest of the svg survives', () => {
  const on = sanitizeSvg('<svg onload="alert(1)"><rect width="5" height="5"/></svg>')
  assert.ok(on)
  assert.ok(!on.includes('onload'))
  assert.ok(!on.includes('alert'))
  assert.ok(on.includes('<rect'))
  const st = sanitizeSvg('<svg><rect style="fill:url(http://evil)" width="5" height="5"/></svg>')
  assert.ok(st)
  assert.ok(!st.includes('style'))
  assert.ok(!st.includes('evil'))
  assert.ok(st.includes('width="5"'))
})

check('R6: external href / xlink:href / javascript: (incl. entity-hidden) are dropped', () => {
  const use = sanitizeSvg('<svg><use href="http://evil/x.svg#a"/></svg>')
  assert.ok(use)
  assert.ok(!use.includes('http://evil'))
  assert.ok(!use.includes('href'))
  const xh = sanitizeSvg('<svg><use xlink:href="javascript:alert(1)"/></svg>')
  assert.ok(xh)
  assert.ok(!xh.includes('javascript'))
  assert.ok(!xh.includes('xlink'))
  // scheme ascuns in entitate numerica: decode-ul se face INAINTE de scanarea periculoasa
  const hid = sanitizeSvg('<svg><use href="javascript&#58;alert(1)"/></svg>')
  assert.ok(hid)
  assert.ok(!hid.includes('javascript'))
  // url() external in fill/paint: picatura; url() local (#id) ramane (R5)
  const urlv = sanitizeSvg('<svg><rect width="5" height="5" fill="url(http://evil/x)"/></svg>')
  assert.ok(urlv)
  assert.ok(!urlv.includes('evil'))
  assert.ok(!urlv.includes('fill'))
})

check('R6: class is dropped and unknown attributes/tags do not survive', () => {
  const cl = sanitizeSvg('<svg><rect class="evil" width="5" height="5"/></svg>')
  assert.ok(cl)
  assert.ok(!cl.includes('class'))
  assert.ok(!cl.includes('evil'))
  assert.ok(cl.includes('width="5"'))
  const ua = sanitizeSvg('<svg data-foo="1" bogus="2"><rect width="5" height="5"/></svg>')
  assert.ok(!ua.includes('data-foo'))
  assert.ok(!ua.includes('bogus'))
  // pattern NU e in whitelist: tag-ul se desface, copiii traiesc
  const pt = sanitizeSvg('<svg><pattern id="p" width="10"><rect width="5" height="5"/></pattern><text>hi</text></svg>')
  assert.ok(pt)
  assert.ok(!pt.includes('<pattern'))
  assert.ok(pt.includes('hi'))
  assert.ok(pt.includes('<rect'))
})

/* ---------------- R7: parseGfmTable + lists ---------------- */

check('R7: header + delimiter + rows parse into columns/rows', () => {
  const t = parseGfmTable(['| A | B |', '| --- | ---: |', '| 1 | 2 |', '| 3 | 4 |'])
  assert.deepEqual(t, { columns: ['A', 'B'], rows: [['1', '2'], ['3', '4']] })
  // delimiter lipsa -> null (positive control: cel de mai sus trece)
  assert.equal(parseGfmTable(['| A | B |', '| 1 | 2 |']), null)
  // delimiter cu alt numar de celule -> null
  assert.equal(parseGfmTable(['| A | B |', '| --- | --- | --- |', '| 1 | 2 |']), null)
  // celule delimiter invalide -> null
  assert.equal(parseGfmTable(['| A | B |', '| x | y |', '| 1 | 2 |']), null)
})

check('R7: consecutive list markers parse into list blocks; a single line stays text', () => {
  const ul = parseRichBlocks('- one\n- two\n- three')
  assert.equal(ul.length, 1)
  assert.equal(ul[0].kind, 'list')
  assert.equal(ul[0].ordered, false)
  assert.deepEqual(ul[0].items, ['one', 'two', 'three'])
  const ol = parseRichBlocks('1. first\n2. second')
  assert.equal(ol[0].kind, 'list')
  assert.equal(ol[0].ordered, true)
  assert.deepEqual(ol[0].items, ['first', 'second'])
  const single = parseRichBlocks('- just one')
  assert.equal(single.length, 1)
  assert.equal(single[0].kind, 'text')
  assert.ok(single[0].text.includes('- just one'))
})

check('R7: a run splits when the ordered/unordered type changes', () => {
  const mixed = parseRichBlocks('- a\n- b\n1. x\n1. y')
  assert.equal(mixed.length, 2)
  assert.equal(mixed[0].ordered, false)
  assert.deepEqual(mixed[0].items, ['a', 'b'])
  assert.equal(mixed[1].ordered, true)
  assert.deepEqual(mixed[1].items, ['x', 'y'])
})

/* ---------------- R8: parseInline ---------------- */

check('R8: **bold**, *italic*, `code` and [label](https://...) tokenize', () => {
  assert.deepEqual(parseInline('a **b** c *i* `d` [e](https://x.y)'), [
    { kind: 'text', text: 'a ' },
    { kind: 'bold', text: 'b' },
    { kind: 'text', text: ' c ' },
    { kind: 'italic', text: 'i' },
    { kind: 'text', text: ' ' },
    { kind: 'code', text: 'd' },
    { kind: 'text', text: ' ' },
    { kind: 'link', text: 'e', href: 'https://x.y' },
  ])
  // '#' e permis ca tinta de link
  const anch = parseInline('[top](#section)')
  assert.equal(anch[0].kind, 'link')
  assert.equal(anch[0].href, '#section')
})

check('R8: [x](javascript:alert(1)) renders as literal text (no link token)', () => {
  const js = parseInline('[x](javascript:alert(1))')
  assert.ok(js.every((t) => t.kind !== 'link'))
  assert.equal(js.map((t) => t.text).join(''), '[x](javascript:alert(1))')
  const ftp = parseInline('[x](ftp://a.b)')
  assert.ok(ftp.every((t) => t.kind !== 'link'))
  assert.equal(ftp.map((t) => t.text).join(''), '[x](ftp://a.b)')
  // inline-uri inchise partial raman literale
  const unc = parseInline('a **b')
  assert.ok(unc.every((t) => t.kind !== 'bold'))
  assert.equal(unc.map((t) => t.text).join(''), 'a **b')
})

check('R8 positive control: the same shape with an http url DOES produce a link token', () => {
  const ok = parseInline('[x](http://a.b)')
  assert.equal(ok[0].kind, 'link')
  assert.equal(ok[0].href, 'http://a.b')
})

/* ---------------- row 47 part 2: clickable links ---------------- */

const { safeExternalUrl, bareUrlLengthAt, markdownLinkTarget } = await import('../src/shared/links.ts')
const linksOf = (text) => parseInline(text).filter((t) => t.kind === 'link').map((t) => ({ text: t.text, href: t.href }))

check('row47-2: the linkify table (bare, markdown, autolink, mailto, trailing punctuation excluded)', () => {
  const table = [
    // [input, expected links]
    ['see https://example.com for more', [{ text: 'https://example.com', href: 'https://example.com' }]],
    ['http://a.b/c?d=1&e=2#f', [{ text: 'http://a.b/c?d=1&e=2#f', href: 'http://a.b/c?d=1&e=2#f' }]],
    ['Go to https://example.com.', [{ text: 'https://example.com', href: 'https://example.com' }]],
    ['first https://a.io, then https://b.io; done', [{ text: 'https://a.io', href: 'https://a.io' }, { text: 'https://b.io', href: 'https://b.io' }]],
    ['really? https://x.dev/path!', [{ text: 'https://x.dev/path', href: 'https://x.dev/path' }]],
    ['(see https://example.com/a)', [{ text: 'https://example.com/a', href: 'https://example.com/a' }]],
    ['https://en.wikipedia.org/wiki/Foo_(bar)', [{ text: 'https://en.wikipedia.org/wiki/Foo_(bar)', href: 'https://en.wikipedia.org/wiki/Foo_(bar)' }]],
    ['"https://q.io/x"', [{ text: 'https://q.io/x', href: 'https://q.io/x' }]],
    ['[the docs](https://docs.example.com/x)', [{ text: 'the docs', href: 'https://docs.example.com/x' }]],
    ['[wiki](https://en.wikipedia.org/wiki/Foo_(bar))', [{ text: 'wiki', href: 'https://en.wikipedia.org/wiki/Foo_(bar)' }]],
    ['[mail me](mailto:a@example.com)', [{ text: 'mail me', href: 'mailto:a@example.com' }]],
    ['write to mailto:team@example.org.', [{ text: 'mailto:team@example.org', href: 'mailto:team@example.org' }]],
    ['<https://auto.link/x>', [{ text: 'https://auto.link/x', href: 'https://auto.link/x' }]],
    ['HTTPS://UPPER.CASE/X', [{ text: 'HTTPS://UPPER.CASE/X', href: 'HTTPS://UPPER.CASE/X' }]],
  ]
  for (const [input, expected] of table) {
    assert.deepEqual(linksOf(input), expected, `links of ${JSON.stringify(input)}`)
  }
  // the surrounding text survives untouched (punctuation stays text)
  const toks = parseInline('Go to https://example.com.')
  assert.equal(toks.map((t) => t.text).join(''), 'Go to https://example.com.')
  assert.equal(toks[toks.length - 1].kind, 'text')
  assert.equal(toks[toks.length - 1].text, '.')
})

check('row47-2: unsafe schemes are refused (bare and markdown), the text stays literal', () => {
  for (const input of [
    '[x](javascript:alert(1))', '[x](data:text/html,hi)', '[x](file:///etc/passwd)', '[x](vbscript:msgbox)',
    '[x](JAVASCRIPT:alert(1))', '[x]( javascript:alert(1))', '[x](ftp://a.b)', '[x](//evil.example)', '[x](https://)',
    'javascript:alert(1)', 'data:text/html;base64,PHNjcmlwdD4=', 'file:///etc/passwd', '<javascript:alert(1)>',
    'mailto:', 'https://', 'https:///nohost',
  ]) {
    const toks = parseInline(input)
    assert.ok(toks.every((t) => t.kind !== 'link'), `no link for ${JSON.stringify(input)}`)
    assert.equal(toks.map((t) => t.text).join(''), input, `literal text kept for ${JSON.stringify(input)}`)
  }
  for (const bad of ['javascript:alert(1)', 'data:x', 'file:///a', ' https://a.b c', 'https://a.b\nc', 'mailto:nobody', 'about:blank', 42, null, 'x'.repeat(5000)]) {
    assert.equal(safeExternalUrl(bad), null, `safeExternalUrl refuses ${JSON.stringify(bad).slice(0, 40)}`)
  }
  // positive controls: the same checker accepts the safe shapes
  assert.equal(safeExternalUrl('https://a.b'), 'https://a.b')
  assert.equal(safeExternalUrl('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080/x')
  assert.equal(safeExternalUrl('mailto:a@b.c'), 'mailto:a@b.c')
  assert.equal(markdownLinkTarget(' #top '), '#top')
  assert.equal(markdownLinkTarget('javascript:void(0)'), null)
})

check('row47-2: URLs inside inline code stay plain text; a URL glued to a word is not linked', () => {
  const code = parseInline('run `curl https://example.com/x` now')
  assert.ok(code.every((t) => t.kind !== 'link'), 'no link inside inline code')
  assert.ok(code.some((t) => t.kind === 'code' && t.text === 'curl https://example.com/x'))
  // the word-boundary rule: xhttps://... is not a URL start
  assert.equal(bareUrlLengthAt('xhttps://a.b', 1), 0)
  assert.equal(bareUrlLengthAt('https://a.b', 0), 'https://a.b'.length)
  // fenced code blocks stay code blocks (the link pass never runs on them)
  const blocks = parseRichBlocks('```\nhttps://example.com/in-code\n```')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].kind, 'code')
})

check('row47-2: a bare URL in a list item and a table cell is a link token at render time', () => {
  const blocks = parseRichBlocks('- item https://list.example/a\n- two\n\n| site | note |\n| --- | --- |\n| https://table.example/b | ok |\n')
  const list = blocks.find((b) => b.kind === 'list')
  const table = blocks.find((b) => b.kind === 'table')
  assert.ok(list && table, 'a list and a table block')
  assert.deepEqual(linksOf(list.items[0]), [{ text: 'https://list.example/a', href: 'https://list.example/a' }])
  assert.deepEqual(linksOf(table.rows[0][0]), [{ text: 'https://table.example/b', href: 'https://table.example/b' }])
})

check('row47-2: richRender builds table cells and links through appendInline (DOM APIs, no textContent-only cells)', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const src = fs.readFileSync(path.join(scriptDir, '../src/renderer/src/richRender.ts'), 'utf8')
  assert.ok(!/td\.textContent = cell/.test(src), 'table cells no longer use textContent only')
  assert.ok(/appendInline\(td, cell\)/.test(src), 'table cells carry the inline tokens')
  assert.ok(/ev\.preventDefault\(\)/.test(src) && /linkOpener\?\.\(external\)/.test(src), 'a link click is prevented and routed to the opener')
})

/* ---------------- row 36 (part B): markdown extras ---------------- */

check('R36 headings: each level #..###### becomes a heading segment; #tag without a space stays text', () => {
  for (let level = 1; level <= 6; level++) {
    const hashes = '#'.repeat(level)
    const segs = parseTextLayout(`${hashes} Title ${level}`)
    assert.equal(segs.length, 1)
    assert.equal(segs[0].kind, 'heading')
    assert.equal(segs[0].level, level)
    assert.equal(segs[0].text, `Title ${level}`)
  }
  // up to 3 leading spaces are allowed (GFM); 7 hashes are not a heading
  assert.equal(parseTextLayout('   ## indented')[0].level, 2)
  assert.equal(parseTextLayout('####### seven')[0].kind, 'para')
  // '#tag' without a space after the #s stays text
  const tag = parseTextLayout('#tag')
  assert.equal(tag.length, 1)
  assert.equal(tag[0].kind, 'para')
  assert.equal(tag[0].text, '#tag')
  // '##' alone (no space) stays text too
  assert.equal(parseTextLayout('##')[0].kind, 'para')
  // headings split the surrounding paragraphs
  const segs = parseTextLayout('before\n## head\nafter')
  assert.deepEqual(segs.map((s) => s.kind), ['para', 'heading', 'para'])
})

check('R36 hr: ---, *** or ___ (3+, spaces allowed) alone becomes hr; under a paragraph line it stays text (setext exclusion)', () => {
  // positive control: alone (start, after a blank line, after a heading) it IS an hr
  assert.deepEqual(parseTextLayout('---'), [{ kind: 'hr' }])
  assert.deepEqual(parseTextLayout('***'), [{ kind: 'hr' }])
  assert.deepEqual(parseTextLayout('___'), [{ kind: 'hr' }])
  assert.deepEqual(parseTextLayout('  ---  '), [{ kind: 'hr' }])
  assert.deepEqual(parseTextLayout('text\n\n---'), [{ kind: 'para', text: 'text' }, { kind: 'hr' }])
  assert.deepEqual(parseTextLayout('## head\n---').map((s) => s.kind), ['heading', 'hr'])
  // 2 characters are not an hr
  assert.equal(parseTextLayout('--')[0].kind, 'para')
  // directly under a paragraph line: a setext underline, it stays text
  const setext = parseTextLayout('title\n---')
  assert.deepEqual(setext.map((s) => s.kind), ['para'])
  assert.equal(setext[0].text, 'title\n---')
  // a blank line resets: the same --- after a blank line IS an hr
  assert.deepEqual(parseTextLayout('title\n\n---').map((s) => s.kind), ['para', 'hr'])
})

check('R36 fences: a # or --- inside a code fence stays code (parseRichBlocks) and verbatim text (parseTextLayout)', () => {
  // the block parser: the fence is a code block, its lines never become segments
  const blocks = parseRichBlocks('```\n# not a heading\n---\n```\n')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].kind, 'code')
  assert.equal(blocks[0].text, '# not a heading\n---')
  // the layout parser only ever sees text blocks; an UNCLOSED fence degrades
  // to plain text (row 23), and its # / --- lines stay verbatim paragraph text
  const segs = parseTextLayout('```\n# not a heading\n---\n```')
  assert.ok(segs.every((s) => s.kind === 'para'))
  assert.equal(segs.map((s) => s.text).join('\n'), '```\n# not a heading\n---\n```')
})

check('R36 blockquote: > lines become a quote segment with the inline text kept', () => {
  const segs = parseTextLayout('> a **quoted** line\n> second')
  assert.equal(segs.length, 1)
  assert.equal(segs[0].kind, 'quote')
  assert.deepEqual(segs[0].lines, ['a **quoted** line', 'second'])
  // '>' alone is an empty quote line
  const segs2 = parseTextLayout('> one\n>\n> two')
  assert.deepEqual(segs2[0].lines, ['one', '', 'two'])
  // a quote interrupts a paragraph and ends at a non-quote line
  assert.deepEqual(parseTextLayout('text\n> quote').map((s) => s.kind), ['para', 'quote'])
  assert.deepEqual(parseTextLayout('> q\nplain').map((s) => s.kind), ['quote', 'para'])
  // nested inline formatting survives inside the quote (parseInline at render)
  const toks = parseInline(segs[0].lines[0])
  assert.ok(toks.some((t) => t.kind === 'bold' && t.text === 'quoted'))
})

check('R36 math inline: $x$ tokenizes with the cleaned text and the raw source; $5 and $10 stays text', () => {
  const toks = parseInline('the value $x$ here')
  const math = toks.find((t) => t.kind === 'math')
  assert.ok(math, 'a $x$ pair must produce a math token')
  assert.equal(math.text, 'x')
  assert.equal(math.raw, 'x')
  // the digit-only price pattern stays text
  const price = parseInline('$5 and $10')
  assert.ok(price.every((t) => t.kind !== 'math'))
  assert.equal(price.map((t) => t.text).join(''), '$5 and $10')
  // a $ followed by a space stays text
  const spaced = parseInline('cost $ 5 dollars')
  assert.ok(spaced.every((t) => t.kind !== 'math'))
  // unclosed $ pairs stay text
  const unc = parseInline('a $ b and $ c')
  assert.ok(unc.every((t) => t.kind !== 'math'))
  // never inside a code span: the backticks win, the $ stays code text
  const inCode = parseInline('`$x$`')
  assert.ok(inCode.every((t) => t.kind !== 'math'))
  assert.ok(inCode.some((t) => t.kind === 'code' && t.text === '$x$'))
  // math sits correctly among the other inline tokens
  const mixed = parseInline('a **b** $x$ *i*')
  assert.deepEqual(mixed.map((t) => t.kind), ['text', 'bold', 'text', 'math', 'text', 'italic'])
  // the cleaned text and the raw source both ride on the token (the DOM half
  // renders text and puts raw in the title attribute)
  const cleaned = parseInline('$a \\cdot b$')
  assert.equal(cleaned[0].kind, 'math')
  assert.equal(cleaned[0].text, 'a · b')
  assert.equal(cleaned[0].raw, 'a \\cdot b')
})

check('R36 math display: single-line and multi-line $$...$$ become math segments with the raw TeX', () => {
  const one = parseTextLayout('$$a \\cdot b$$')
  assert.equal(one.length, 1)
  assert.equal(one[0].kind, 'math')
  assert.equal(one[0].raw, 'a \\cdot b')
  // spanning lines: the raw TeX is the joined content, cleaned at render
  const multi = parseTextLayout(['$$', 'r_{\\text{total}} = n', '\\cdot 2', '$$'].join('\n'))
  assert.equal(multi.length, 1)
  assert.equal(multi[0].kind, 'math')
  assert.equal(multi[0].raw, 'r_{\\text{total}} = n\n\\cdot 2')
  // an opening line carrying content: $$x = 1 ... y$$
  const open = parseTextLayout(['$$x = 1', 'y$$'].join('\n'))
  assert.equal(open[0].kind, 'math')
  assert.equal(open[0].raw, 'x = 1\ny')
  // $$ mid-paragraph (not at line start) is not a display block
  const inline = parseTextLayout('a $$x$$ b')
  assert.ok(inline.every((s) => s.kind !== 'math'))
  // an unclosed $$ stays plain text (row 23: only closed blocks render)
  const unclosed = parseTextLayout('intro\n$$unclosed\nmore text')
  assert.ok(unclosed.every((s) => s.kind === 'para'))
  assert.equal(unclosed.map((s) => s.text).join('\n'), 'intro\n$$unclosed\nmore text')
  // streaming: the split keeps the unclosed $$ in the plain tail
  const split = splitStreamingBlocks('before\n$$unclosed math\n')
  assert.equal(split.tail, 'before\n$$unclosed math')
  // and a closed $$ block before a closed fence stays a done text block
  const ssplit = splitStreamingBlocks('$$x\ny$$\n```js\ncode\n```\n')
  assert.equal(ssplit.done.length, 2)
})

check('R36 review: a long run of spaces after # before a \\u2028 parses in linear time (no regex backtracking)', () => {
  // positive control of the shape: the same line is a heading
  const line = '# ' + ' '.repeat(200000) + 'a\u2028b'
  const t0 = performance.now()
  const segs = parseTextLayout(line)
  const ms = performance.now() - t0
  assert.equal(segs[0].kind, 'heading')
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`)
  // a quote line carrying a \u2028 keeps its text
  assert.deepEqual(parseTextLayout('> a\u2028b')[0].lines, ['a\u2028b'])
})

check('R36 review: a $$ line that is not one closed block ($$$$, $$a$$ = $$b$$) stays text and does not swallow later lines', () => {
  assert.deepEqual(parseTextLayout('$$$$\n## H').map((s) => s.kind), ['para', 'heading'])
  assert.deepEqual(parseTextLayout('$$a$$ = $$b$$\n## H').map((s) => s.kind), ['para', 'heading'])
  assert.deepEqual(parseTextLayout('$$ $$\n\n## H').map((s) => s.kind), ['para', 'heading'])
  // positive control: a real single-line block still is one
  assert.deepEqual(parseTextLayout('$$a$$\n## H').map((s) => s.kind), ['math', 'heading'])
})

check('R36 review: the canvas markdown preview (#canvasBody, renderRichInto) styles headings, hr, blockquote and formulas like the chat', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const html = fs.readFileSync(path.join(scriptDir, '../src/renderer/index.html'), 'utf8')
  for (const el of ['h1', 'h6', 'hr', 'blockquote', 'code[data-math]']) {
    // positive control: the chat container carries the rule
    assert.ok(html.includes(`.agent-text ${el}`), `.agent-text ${el} missing`)
    assert.ok(html.includes(`#canvasBody ${el}`), `#canvasBody ${el} missing: the canvas preview would show UA defaults`)
  }
})

check('R36 cleanTeX: the documented mappings and nothing else', () => {
  assert.equal(cleanTeX('\\text{total}'), 'total')
  assert.equal(cleanTeX('r_{\\text{total}} = n'), 'r_total = n')
  assert.equal(cleanTeX('a \\cdot b'), 'a · b')
  assert.equal(cleanTeX('x \\approx y'), 'x ≈ y')
  assert.equal(cleanTeX('a \\times b'), 'a × b')
  assert.equal(cleanTeX('x \\leq y'), 'x ≤ y')
  assert.equal(cleanTeX('x \\geq y'), 'x ≥ y')
  assert.equal(cleanTeX('\\alpha + \\omega'), 'α + ω')
  assert.equal(cleanTeX('n_{i}^{2}'), 'n_i^2')
  assert.equal(cleanTeX('x_{\\alpha}'), 'x_α')
  // unknown commands stay verbatim; plain text is untouched
  assert.equal(cleanTeX('\\frac{a}{b}'), '\\frac{a}{b}')
  assert.equal(cleanTeX('plain 123'), 'plain 123')
  // the screenshot case from the row: r_{\text{total}} reads as r_total
  assert.equal(cleanTeX('r_{\\text{total}} = \\sum_{i} x_{i}'), 'r_total = \\sum_i x_i')
})

check('R36 <script> inside a heading or formula stays text (pure half: the segment carries the literal string)', () => {
  // the parser never turns model text into markup: the heading segment holds
  // '<script>...' as its text, and the math raw keeps the TeX verbatim. The
  // DOM half renders both through textContent (createElement only), so the
  // script can never become an element.
  const h = parseTextLayout('## <script>alert(1)</script>')
  assert.equal(h.length, 1)
  assert.equal(h[0].kind, 'heading')
  assert.equal(h[0].text, '<script>alert(1)</script>')
  const m = parseTextLayout('$$<script>alert(1)</script>$$')
  assert.equal(m[0].kind, 'math')
  assert.equal(m[0].raw, '<script>alert(1)</script>')
  assert.equal(cleanTeX(m[0].raw), '<script>alert(1)</script>')
  // and in inline text the same string stays a plain text token
  const t = parseInline('a <script>alert(1)</script> b')
  assert.equal(t.map((x) => x.text).join(''), 'a <script>alert(1)</script> b')
  assert.ok(t.every((x) => x.kind === 'text'))
})

/* ---------------- fixtures: fake-ollama rich answers parse as V9-V12 expect ---------------- */

check('fixtures: the fake-ollama [[RICH:*]] answers parse into the block kinds V9-V12 assert', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const src = fs.readFileSync(path.join(scriptDir, 'fake-ollama.mjs'), 'utf8')
  const m = /const RICH_FIXTURES = (\{[\s\S]*?\n\});/.exec(src)
  assert.ok(m, 'RICH_FIXTURES map not found in fake-ollama.mjs')
  // eslint-disable-next-line no-eval: own repo script, a const object literal
  const fixtures = eval('(' + m[1] + ')')
  const kinds = (text) => parseRichBlocks(text).map((b) => b.kind).join(',')
  // V9a: the script svg hard-rejects -> code block, raw alert text visible
  assert.equal(kinds(fixtures['[[RICH:SVG_SCRIPT]]']), 'text,code')
  assert.ok(fixtures['[[RICH:SVG_SCRIPT]]'].includes('alert(1)'))
  // V9b: the benign svg -> svg block
  assert.equal(kinds(fixtures['[[RICH:SVG_OK]]']), 'text,svg')
  // V10: valid chart -> chart block with the title and 3 labels; the bad
  // spec -> the chart-invalid card (row 64 part 1), raw JSON kept
  assert.equal(kinds(fixtures['[[RICH:CHART_OK]]']), 'text,chart')
  assert.ok(fixtures['[[RICH:CHART_OK]]'].includes('Q3 sales'))
  assert.equal(kinds(fixtures['[[RICH:CHART_BAD]]']), 'text,chart-invalid')
  // row 64 part 1: the new-spec fixture (x form, 2 series, unit) is a valid
  // chart block too
  assert.equal(kinds(fixtures['[[RICH:CHART_NEW]]']), 'text,chart')
  // V11: pipe table -> table block
  assert.equal(kinds(fixtures['[[RICH:TABLE]]']), 'text,table')
  // V12: ts fence -> code block with the exact text the copy button must write
  assert.equal(kinds(fixtures['[[RICH:CODE]]']), 'text,code')
  assert.ok(fixtures['[[RICH:CODE]]'].includes('const answer: number = 42\nconsole.log(answer)'))
})

/* ---------------- guard: the DOM half never regresses to innerHTML / new classes ---------------- */

check('guard: richRender.ts assigns no innerHTML and uses only pre-existing CSS classes', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const src = fs.readFileSync(path.join(scriptDir, '../src/renderer/src/richRender.ts'), 'utf8')
  // positive controls: both patterns must catch a violation written in this test
  const innerRe = /\.innerHTML\s*=/
  assert.ok(innerRe.test('el.innerHTML = modelText'), 'the innerHTML pattern must match a sample violation')
  assert.ok(!innerRe.test(src), 'richRender.ts must not assign innerHTML (XSS rule, plan §2.1)')
  const classRe = /\.className\s*=\s*'([^']+)'/g
  const sampleMatch = /\.className\s*=\s*'([^']+)'/.exec("x.className = 'brand-new-class'")
  assert.ok(sampleMatch, 'the class pattern must match a sample violation')
  const used = [...src.matchAll(classRe)].map((m) => m[1])
  assert.ok(used.length > 0, 'the class scan must find the real assignments (pattern works on the real file)')
  // the frozen visual language: only classes that already exist in index.html
  // ('m-badge' and 'caret' join the list with row 23 §2.2: the .codebox
  // language label and the streaming caret - both classes are defined in
  // index.html; .m-badge is even listed in its frozen-classes comment,
  // .ep-row/.ep-dot/.m-badge, and .caret drives the streaming dot)
  // owner 2026-12-18: the artifact buttons' glyphs (Code, Preview, Copy,
  // Download, Save, Open in canvas) join the list: one CSS mask definition
  // per glyph in index.html, masked in the button's own colour
  const known = ['codebox', 'icon-btn', 'summary-box', 'result-actions', 'act', 'data', 'num', 'm-badge', 'caret', 'act-ico-code', 'act-ico-eye', 'act-ico-copy', 'act-ico-dl', 'act-ico-save', 'act-ico-canvas']
  // a className may carry several classes ('act act-ico-copy'): each one is
  // checked against the list on its own
  for (const c of used) for (const one of c.split(' ')) assert.ok(known.includes(one), `new CSS class not allowed (frozen visual language): ${c}`)
})

check('wiring: renderMessage keeps the message still streaming on the streaming path (plan §2.1 review-1 F2, row 23 §2.2)', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const src = rendererMainSource()
  const fnStart = src.indexOf('function renderMessage(m: Msg)')
  assert.ok(fnStart > 0, 'renderMessage must exist in main.ts')
  const body = src.slice(fnStart, src.indexOf('\nfunction ', fnStart + 10))
  // row 23 (§2.2) rewired this: the still-streaming message renders through
  // renderStreamingInto (closed fenced blocks only, the open tail plain -
  // R2 intact), and renderRichInto is the else branch for the final answer.
  // The guard keeps its row-04 intent: a re-render mid-stream must never
  // rich-render the partial answer.
  const guardRe = /if \(activeStream\?\.msg === m\) renderStreamingInto\(textEl, m\.text\)\s*else renderRichInto\(textEl, m\.text\)/
  // positive controls: the violation this guard exists for - the rich render
  // without the streaming check (the row-04 defect) - must not match, and
  // the real two-branch form must
  const badForm = 'renderRichInto(textEl, m.text)'
  assert.ok(!guardRe.test(badForm), 'control: the unguarded rich render must not match')
  const okForm = 'if (activeStream?.msg === m) renderStreamingInto(textEl, m.text)\n    else renderRichInto(textEl, m.text)'
  assert.ok(guardRe.test(okForm), 'control: the real two-branch form must match')
  assert.ok(guardRe.test(body), 'renderMessage must keep the streaming message on renderStreamingInto, with renderRichInto only as the else branch')
})

/* ---------------- row 56 part 11: a line after a list starts a paragraph ---------------- */

check('row 56 part 11: a non-indented, non-marker line right after a list ends it (new block, not glued to the last bullet)', () => {
  const owner = 'Files:\n- src/pages/index.astro - page\n- public/favicon.svg - favicon\nVrei sa detiez ceva?'
  const blocks = parseRichBlocks(owner)
  assert.deepEqual(blocks.map((b) => b.kind), ['text', 'list', 'text'])
  assert.deepEqual(blocks[1].items, ['src/pages/index.astro - page', 'public/favicon.svg - favicon'])
  assert.equal(blocks[2].text, 'Vrei sa detiez ceva?')
  // the text layout (a single-item list stays plain text, R7): the line after
  // the bullet is its own paragraph, the bullet keeps its own
  const single = parseTextLayout('Intro\n\n- public/favicon.svg - favicon\nVrei sa detiez?')
  assert.deepEqual(single.map((x) => [x.kind, x.text]), [
    ['para', 'Intro'], ['para', '- public/favicon.svg - favicon'], ['para', 'Vrei sa detiez?'],
  ])
  // the list lines kept together in one text block end at the plain line
  const kept = parseTextLayout('Fisiere:\n- a\n- b\nUrmatorul paragraf')
  assert.equal(kept.length, 2)
  assert.equal(kept[1].text, 'Urmatorul paragraf')
  // an indented continuation stays with its bullet (not a new paragraph)
  const cont = parseTextLayout('- item one\n  continues here\nAfter')
  assert.deepEqual(cont.map((x) => x.text), ['- item one\n  continues here', 'After'])
  // positive control: plain lines with no list stay one paragraph (soft breaks)
  assert.equal(parseTextLayout('line one\nline two').length, 1)
})

/* ---------------- pure half: no DOM at module load ---------------- */

check('pure half loads in Node with no DOM at module scope (test-guards pattern)', () => {
  // importul de mai sus a reusit in Node; orice acces DOM la nivel de modul
  // ar fi aruncat aici. Reafirma mediul:
  assert.equal(typeof document, 'undefined')
  assert.equal(typeof window, 'undefined')
})

/* ---------------- row 58 part 1 (d): incomplete artifact fences ---------------- */

check('row58 (d): an unclosed ```artifact fence is an artifact block marked incomplete (unclosed), not plain text', () => {
  const svgBody = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">\n<rect width="10" height="10"/>\n<!-- l [...truncated]'
  const blocks = parseRichBlocks('Here it is:\n\n```artifact svg Pisica verde total\n' + svgBody)
  assert.equal(blocks[0].kind, 'text')
  assert.equal(blocks[0].text, 'Here it is:')
  const art = blocks.find((b) => b.kind === 'artifact')
  assert.ok(art, `no artifact block: ${JSON.stringify(blocks)}`)
  assert.equal(art.incomplete, 'unclosed')
  assert.equal(art.meta.title, 'Pisica verde total')
  assert.equal(art.text, svgBody)
  assert.ok(!blocks.some((b) => b.kind === 'text' && b.text.includes('<svg')), 'the raw source never shows as text')
  // positive control: the same fence closed and clean is a normal artifact
  const ok = parseRichBlocks('```artifact svg Pisica verde total\n<svg/>\n```').find((b) => b.kind === 'artifact')
  assert.ok(ok && ok.incomplete === undefined)
})

check('row58 (d): a closed artifact whose body carries the [...truncated] marker is marked incomplete (truncated)', () => {
  const art = parseRichBlocks('```artifact html Page\n<p>a</p> [...truncated]\n```').find((b) => b.kind === 'artifact')
  assert.ok(art)
  assert.equal(art.incomplete, 'truncated')
})

check('row58 (d): an unclosed non-artifact fence still stays plain (R2), and an invalid artifact fence too', () => {
  assert.ok(parseRichBlocks('x\n```js\nlet a').every((b) => b.kind === 'text'))
  assert.ok(parseRichBlocks('x\n```artifact nokind\nlet a').every((b) => b.kind === 'text'))
})

check('row58 (d): while streaming, the unclosed artifact fence stays the plain tail (only the final render makes the card)', () => {
  const split = splitStreamingBlocks('Here:\n```artifact svg Cat\n<svg>')
  assert.equal(split.tail, '```artifact svg Cat\n<svg>')
})

await Promise.all(pending)
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_RICH_RENDER_TESTS_PASSED')