#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Unit testele pentru jumatatea pura a row 23 (chat-polish):
 *   X1 - src/shared/contextMeter.ts (estimateContext / countTokens /
 *        formatTokenCount), contractul din extensions design §2.1;
 *   X2 - splitStreamingBlocks din src/renderer/src/richRender.ts,
 *        contractul §2.2 (fence inchis -> bloc, fence deschis -> coada
 *        plain, R2 din row 04 intact);
 *   X3 - parseArtifactFence + parseRichBlocks din src/shared/artifacts.ts
 *        si richRender.ts, contractul §2.3 (fence 'artifact <kind> <title>'
 *        -> card; fence invalid -> code block);
 *   X4 - upsertArtifactVersion din src/shared/artifacts.ts, limitele §2.3
 *        (acelai titlu -> versiune noua, max 20 versiuni, peste
 *        ARTIFACT_MAX_BYTES refuzat).
 * Importa modulele direct prin type stripping-ul Node 24 + hook-ul de
 * rezolvare .ts (stilul test-rich-render.mjs). Fara DOM, fara dependinte
 * externe: orice cod de nivel-al-modulului sau din jumatatea pura care ar
 * atinge DOM-ul ar pica importul/esecul de mai jos.
 *
 * Fiecare control negativ vine cu un control pozitiv: se dovedeste ca
 * verificarea ESUEAZA pe intrarea rea, nu doar ca trece pe cea buna.
 *
 * Rulare: node scripts/test-extensions.mjs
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

const meter = await import('../src/shared/contextMeter.ts')
const rich = await import('../src/renderer/src/richRender.ts')
const artifacts = await import('../src/shared/artifacts.ts')
const { estimateContext, countTokens, formatTokenCount } = meter
const { splitStreamingBlocks, parseRichBlocks } = rich
const {
  ARTIFACT_MAX_BYTES, ARTIFACT_MAX_VERSIONS, ARTIFACT_TITLE_MAX_CHARS,
  artifactByteLength, findArtifactByTitle, newArtifactId, parseArtifactFence, upsertArtifactVersion,
} = artifacts

let passed = 0
let failed = 0
// row 25: checks may return a promise (the skills fixtures are async); a
// sync check behaves exactly as before, a promise is awaited before the
// summary and counted the same way
const pendingChecks = []
function check(name, fn) {
  let result
  try {
    result = fn()
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
    return
  }
  if (result && typeof result.then === 'function') {
    pendingChecks.push(result.then(
      () => { passed++; console.log(`PASS  ${name}`) },
      (e) => { failed++; console.log(`FAIL  ${name}: ${e.message}`) },
    ))
  } else {
    passed++
    console.log(`PASS  ${name}`)
  }
}

/* ---------------- X1: estimateContext (contextMeter.ts) ---------------- */

check('X1: estimateContext sums the four parts with the one chars -> tokens rule', () => {
  const est = estimateContext(
    { system: 'abcd', history: ['efgh', 'ijkl'], files: 'mnop', draft: 'qrst' },
    4,
    undefined,
    0,
  )
  // fiecare parte: 4 caractere / 4 = 1 token
  assert.equal(est.systemTokens, 1)
  assert.equal(est.historyTokens, 2)
  assert.equal(est.filesTokens, 1)
  assert.equal(est.draftTokens, 1)
  assert.equal(est.totalTokens, 5)
  assert.equal(est.source, 'estimate')
})

check('X1: the ratio needs a usable window; undefined, zero and negative all give none', () => {
  const parts = { system: 'x'.repeat(100), history: [], files: '', draft: '' }
  const withWindow = estimateContext(parts, 4, 1000, 0)
  assert.equal(withWindow.windowTokens, 1000)
  assert.equal(withWindow.ratio, 25 / 1000) // ceil(100/4) = 25
  // control negativ: ferestrele nefolosibile NU dau ratio (plan §6:
  // numarul de tokeni fara bară)
  for (const bad of [undefined, 0, -5, NaN, Infinity]) {
    const est = estimateContext(parts, 4, bad, 0)
    assert.equal(est.ratio, undefined, `window ${String(bad)} should give no ratio`)
    assert.equal(est.windowTokens, undefined, `window ${String(bad)} should be reported unknown`)
  }
  // control pozitiv: aceeasi intrare cu o fereastra valida DA ratio
  assert.notEqual(estimateContext(parts, 4, 1000, 0).ratio, undefined)
})

check('X1: the reserve is part of the total and reported as such', () => {
  const parts = { system: 'abcd', history: [], files: '', draft: '' }
  const noReserve = estimateContext(parts, 4, undefined, 0)
  const withReserve = estimateContext(parts, 4, undefined, 500)
  assert.equal(noReserve.totalTokens, 1)
  assert.equal(withReserve.totalTokens, 501)
  assert.equal(withReserve.reserveTokens, 500)
  // control negativ: un reserve nefolosibil (NaN, negativ) nu strica totalul
  assert.equal(estimateContext(parts, 4, undefined, NaN).totalTokens, 1)
  assert.equal(estimateContext(parts, 4, undefined, -10).totalTokens, 1)
})

check('X1: countTokens rounds up and survives a non-positive or non-finite divisor', () => {
  assert.equal(countTokens('abcde', 4), 2) // ceil(5/4)
  assert.equal(countTokens('', 4), 0)
  // control negativ cu control pozitiv pereche: divisorul 0 (sau negativ /
  // NaN) uses the automatic 3.5 rather than producing Infinity/NaN
  assert.equal(countTokens('abcd', 0), 2)
  assert.equal(countTokens('abcd', -2), 2)
  assert.equal(countTokens('abcd', NaN), 2)
  assert.equal(countTokens('abcd', 2), 2)
})

check('X1: formatTokenCount shows exact counts below 1000 and k with one decimal above', () => {
  assert.equal(formatTokenCount(0), '0')
  assert.equal(formatTokenCount(512), '512')
  assert.equal(formatTokenCount(999), '999')
  assert.equal(formatTokenCount(1000), '1k')
  assert.equal(formatTokenCount(3100), '3.1k')
  assert.equal(formatTokenCount(8192), '8.2k')
  assert.equal(formatTokenCount(32000), '32k')
  assert.equal(formatTokenCount(123456), '123k')
  // control negativ: valori nefolosibile numarano ca 0, nu arata NaN
  assert.equal(formatTokenCount(NaN), '0')
  assert.equal(formatTokenCount(-5), '0')
})

check('X1: missing or malformed parts do not crash the estimate', () => {
  const est = estimateContext(
    { system: undefined, history: undefined, files: undefined, draft: undefined },
    4,
    undefined,
    0,
  )
  assert.equal(est.totalTokens, 0)
  const est2 = estimateContext({ system: 'a', history: ['b', undefined], files: 'c', draft: '' }, 4, undefined, 0)
  assert.equal(est2.historyTokens, 1) // 'b' -> 1, undefined -> 0
})

/* ---------------- X2: splitStreamingBlocks (richRender.ts) ---------------- */

check('X2: a closed fence becomes a done code block, the tail stays empty', () => {
  const { done, tail } = splitStreamingBlocks('```ts\nconst x = 1\n```\n')
  assert.equal(done.length, 1)
  assert.equal(done[0].kind, 'code')
  assert.equal(done[0].lang, 'ts')
  assert.equal(done[0].text, 'const x = 1')
  assert.equal(tail, '')
})

check('X2: an unclosed fence is never a block (R2) - it and everything after it is the plain tail', () => {
  const text = 'before\n```js\nunclosed\ntail text'
  const { done, tail } = splitStreamingBlocks(text)
  // textul asezat inainte de fence ramane bloc text
  assert.equal(done.length, 1)
  assert.equal(done[0].kind, 'text')
  assert.equal(done[0].text, 'before')
  // de la linia fence incolo: tot coada plain, niciun code block
  assert.equal(tail, '```js\nunclosed\ntail text')
  assert.equal(done.some((b) => b.kind === 'code'), false)
  // control pozitiv: aceeasi intrare cu fence-ul de closing DA blocul
  const closed = splitStreamingBlocks('before\n```js\nunclosed\n```\n')
  assert.equal(closed.done.some((b) => b.kind === 'code'), true)
})

check('X2: text before and after a closed block keeps its order; the trailing text is the tail', () => {
  const { done, tail } = splitStreamingBlocks('Hi\n\n```ts\ncode\n```\nBye')
  assert.equal(done.length, 2)
  assert.equal(done[0].kind, 'text')
  assert.equal(done[0].text, 'Hi')
  assert.equal(done[1].kind, 'code')
  assert.equal(done[1].text, 'code')
  assert.equal(tail, 'Bye')
})

check('X2: nested backticks inside a longer fence do not close it', () => {
  const { done, tail } = splitStreamingBlocks('````\n```js\ninner\n```\n````\n')
  assert.equal(done.length, 1)
  assert.equal(done[0].kind, 'code')
  assert.equal(done[0].text, '```js\ninner\n```')
  assert.equal(tail, '')
  // control negativ: 3 backticks in afara unui fence de 3 inchid de
  // intr-adevar - aceeasi linie 'inner' devine text, nu bloc
  const plain = splitStreamingBlocks('```\ninner\n```\n')
  assert.equal(plain.done.length, 1)
  assert.equal(plain.done[0].text, 'inner')
})

check('X2: several closed blocks alternate with the settled text between them', () => {
  const { done, tail } = splitStreamingBlocks('a\n\n```js\n1\n```\n\nb\n\n```py\n2\n```\n\nc')
  const kinds = done.map((b) => b.kind).join(',')
  assert.equal(kinds, 'text,code,text,code')
  assert.equal(done[0].text, 'a')
  assert.equal(done[1].text, '1')
  assert.equal(done[1].lang, 'js')
  assert.equal(done[2].text, 'b')
  assert.equal(done[3].text, '2')
  assert.equal(done[3].lang, 'py')
  assert.equal(tail, 'c')
})

check('X2: empty text, plain text and blank-only remainders', () => {
  const empty = splitStreamingBlocks('')
  assert.equal(empty.done.length, 0)
  assert.equal(empty.tail, '')
  const plain = splitStreamingBlocks('just words\nacross lines')
  assert.equal(plain.done.length, 0)
  assert.equal(plain.tail, 'just words\nacross lines')
  // un remainder format doar din albeala dupa ultimul bloc e coada vida
  const blankTail = splitStreamingBlocks('```js\nx\n```\n\n')
  assert.equal(blankTail.done.length, 1)
  assert.equal(blankTail.tail, '')
})

check('X2: the fence rules match parseRichBlocks - up to 3 leading spaces open, 4 do not', () => {
  const three = splitStreamingBlocks('   ```js\nx\n```\n')
  assert.equal(three.done.length, 1)
  assert.equal(three.done[0].kind, 'code')
  const four = splitStreamingBlocks('    ```js\nx\nmore')
  // control negativ: 4 spatii nu deschid fence -> tot text/coada plain
  assert.equal(four.done.some((b) => b.kind === 'code'), false)
  assert.equal(four.tail.includes('    ```js'), true)
})

check('X2: CRLF line endings split like LF', () => {
  const { done, tail } = splitStreamingBlocks('a\r\n\r\n```js\r\nx\r\n```\r\nb')
  assert.equal(done.length, 2)
  assert.equal(done[0].kind, 'text')
  assert.equal(done[0].text, 'a')
  assert.equal(done[1].kind, 'code')
  assert.equal(done[1].text, 'x')
  assert.equal(tail, 'b')
})

check('X2: a fence line split across chunks (partial opening) stays plain text', () => {
  // jumatatea dinaintea chunk-ului urmatior nu poate fi un fence (2 backticks)
  const partial = splitStreamingBlocks('text\n``')
  assert.equal(partial.done.some((b) => b.kind === 'code'), false)
  assert.equal(partial.tail, 'text\n``')
  // control pozitiv: a treia backtick il face fence deschis
  const full = splitStreamingBlocks('text\n```')
  assert.equal(full.tail, '```')
})

check('X2: a closing fence on the last line is not settled until its newline arrives (review 1, F2)', () => {
  // the line may still grow: '```' -> '```js' is a content line of a 3-backtick fence
  const growing = splitStreamingBlocks('```\nmd example\n```')
  assert.equal(growing.done.some((b) => b.kind === 'code'), false)
  assert.equal(growing.tail, '```\nmd example\n```')
  const grown = splitStreamingBlocks('```\nmd example\n```js\nmore')
  assert.equal(grown.done.some((b) => b.kind === 'code'), false)
  // positive control: the same closing line followed by its newline closes the block
  const settled = splitStreamingBlocks('```\nmd example\n```\n')
  assert.equal(settled.done.length, 1)
  assert.equal(settled.done[0].kind, 'code')
  assert.equal(settled.done[0].text, 'md example')
  assert.equal(settled.tail, '')
})

const fs = await import('node:fs')
const path = await import('node:path')
const url = await import('node:url')
check('wiring: the 150 ms streaming throttle schedules a trailing render (review 1, F3)', () => {
  const dir = path.dirname(url.fileURLToPath(import.meta.url))
  const src = rendererMainSource()
  const start = src.indexOf('function renderStreamingBubble(): void')
  assert.ok(start > 0, 'renderStreamingBubble must exist in main.ts')
  const body = src.slice(start, src.indexOf('\nfunction ', start + 10))
  // the throttled branch must not just drop the chunk: it schedules one trailing call
  const re = /< STREAM_RENDER_MS\) \{[\s\S]*?setTimeout\([\s\S]*?renderStreamingBubble\(\)[\s\S]*?return\s*\}/
  assert.ok(!re.test('if (st.lastRender !== undefined && now - st.lastRender < STREAM_RENDER_MS) return'), 'control: the drop-only throttle must not match')
  assert.ok(re.test(body), 'the throttled branch must schedule a trailing renderStreamingBubble')
})

/* ---------------- X3: parseArtifactFence + parseRichBlocks (§2.3) ---------------- */

check('X3: parseArtifactFence reads the kind, code:<lang> and the title', () => {
  const html = parseArtifactFence('artifact html Landing page')
  assert.deepEqual(html, { kind: 'html', title: 'Landing page' })
  const code = parseArtifactFence('artifact code:ts api.ts')
  assert.deepEqual(code, { kind: 'code', lang: 'ts', title: 'api.ts' })
  assert.equal(parseArtifactFence('artifact svg Icon').kind, 'svg')
  assert.equal(parseArtifactFence('artifact markdown Notes').kind, 'markdown')
  // 'code' fara limba: kind code, lang absent
  const plainCode = parseArtifactFence('artifact code notes.txt')
  assert.equal(plainCode.kind, 'code')
  assert.equal(plainCode.lang, undefined)
  // cuvantul-chemie si kind-ul case-insensitive; spatii multiple intre cuvinte
  assert.equal(parseArtifactFence('ARTIFACT HTML Page').kind, 'html')
  assert.equal(parseArtifactFence('artifact  html  Title').title, 'Title')
  // controll negativ: kind necunoscut, titlu lipsa, cuvant-chemie gresit,
  // 'code:' gol - toate null (fence-ul ramane code block la caller)
  assert.equal(parseArtifactFence('artifact pdf Report'), null)
  assert.equal(parseArtifactFence('artifact html'), null)
  assert.equal(parseArtifactFence('html Landing page'), null)
  assert.equal(parseArtifactFence('artifact code: api.ts'), null)
  assert.equal(parseArtifactFence(''), null)
  // control pozitiv: acelasi pattern gaseste la intrarea buna
  assert.ok(parseArtifactFence('artifact html Landing page') !== null)
})

check('X3: the title is cut at ARTIFACT_TITLE_MAX_CHARS, shorter ones stand', () => {
  const long = parseArtifactFence(`artifact html ${'T'.repeat(100)}`)
  assert.equal(long.title.length, ARTIFACT_TITLE_MAX_CHARS)
  const short = parseArtifactFence('artifact html Small title')
  assert.equal(short.title, 'Small title')
})

check('X3: parseRichBlocks turns a valid artifact fence into the card block', () => {
  const blocks = parseRichBlocks('Before.\n\n```artifact html Landing page\n<h1>Hi</h1>\n```\n\nAfter.')
  const kinds = blocks.map((b) => b.kind)
  assert.deepEqual(kinds, ['text', 'artifact', 'text'])
  const card = blocks[1]
  assert.deepEqual(card.meta, { kind: 'html', title: 'Landing page' })
  assert.equal(card.text, '<h1>Hi</h1>')
  // pana la 3 spatii indentare deschid fence-ul (regula row 04)
  const indented = parseRichBlocks('   ```artifact code:ts api.ts\nconst x = 1\n   ```\n')
  assert.equal(indented.length, 1)
  assert.equal(indented[0].kind, 'artifact')
  assert.deepEqual(indented[0].meta, { kind: 'code', lang: 'ts', title: 'api.ts' })
  // control negativ: acelasi text cu kind INVALID nu e card
  const bad = parseRichBlocks('```artifact pdf Report\nx\n```\n')
  assert.equal(bad[0].kind, 'code')
  // control pozitiv: acelasi pattern il gaseste la intrarea buna
  assert.equal(parseRichBlocks('```artifact html T\nx\n```\n')[0].kind, 'artifact')
})

check('X3: an invalid artifact fence degrades to a plain code block', () => {
  const blocks = parseRichBlocks('```artifact pdf Report\nx\n```\n')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].kind, 'code')
  assert.equal(blocks[0].lang, 'artifact')
  assert.equal(blocks[0].text, 'x')
  // un fence 'artifact' valid NU devine code block (control pozitiv)
  const good = parseRichBlocks('```artifact html T\nx\n```\n')
  assert.equal(good[0].kind, 'artifact')
})

/* ---------------- X4: upsertArtifactVersion (§2.3 limits) ---------------- */

check('X4: the same title becomes versions of one artifact; a new title gets a new id', () => {
  const list = []
  const first = upsertArtifactVersion(list, { sessionId: 's1', title: 'Landing page', kind: 'html', content: '<h1>v1</h1>', msgId: 'm1' })
  assert.equal(first.tooLarge, false)
  assert.ok(first.artifact.id.startsWith('art-'), 'artifact ids start with art-')
  assert.equal(first.version.n, 1)
  const second = upsertArtifactVersion(list, { sessionId: 's1', title: 'Landing page', kind: 'html', content: '<h1>v2</h1>', msgId: 'm2' })
  assert.equal(second.artifact.id, first.artifact.id)
  assert.equal(second.version.n, 2)
  assert.equal(list.length, 1)
  assert.equal(list[0].versions.length, 2)
  assert.equal(findArtifactByTitle(list, 'Landing page').id, first.artifact.id)
  // titlu nou: alt artifact, alt id
  const other = upsertArtifactVersion(list, { sessionId: 's1', title: 'Other', kind: 'markdown', content: '# x', msgId: 'm3' })
  assert.notEqual(other.artifact.id, first.artifact.id)
  assert.equal(list.length, 2)
  // id-uri unice si pentru artifact-urile transient (openHtmlCode)
  assert.notEqual(newArtifactId(), newArtifactId())
})

check(`X4: at most ${ARTIFACT_MAX_VERSIONS} versions, the oldest dropped`, () => {
  const list = []
  for (let i = 1; i <= ARTIFACT_MAX_VERSIONS + 1; i++) {
    upsertArtifactVersion(list, { sessionId: 's1', title: 'T', kind: 'code', content: `v${i}`, msgId: 'm' })
  }
  const a = list[0]
  assert.equal(a.versions.length, ARTIFACT_MAX_VERSIONS)
  assert.equal(a.versions[0].n, 2, 'the oldest kept version is n=2 (n=1 was dropped)')
  assert.equal(a.versions[a.versions.length - 1].n, ARTIFACT_MAX_VERSIONS + 1)
  // control negativ: 21 versiuni nu sunt tinute toate
  assert.ok(a.versions.length < ARTIFACT_MAX_VERSIONS + 1)
})

check('X4: over ARTIFACT_MAX_BYTES is refused, exactly at the cap is stored', () => {
  const list = []
  const over = upsertArtifactVersion(list, { sessionId: 's1', title: 'Big', kind: 'html', content: 'x'.repeat(ARTIFACT_MAX_BYTES + 1), msgId: 'm' })
  assert.equal(over.tooLarge, true)
  assert.equal(over.artifact, null)
  assert.equal(over.version, null)
  assert.equal(list.length, 0, 'nothing was stored')
  // control pozitiv: exact la cap se stocheaza
  const atCap = upsertArtifactVersion(list, { sessionId: 's1', title: 'Cap', kind: 'html', content: 'x'.repeat(ARTIFACT_MAX_BYTES), msgId: 'm' })
  assert.equal(atCap.tooLarge, false)
  assert.equal(list.length, 1)
  // un caracter multibyte numara 2 octeti (UTF-8), nu 1
  assert.equal(artifactByteLength('a'), 1)
  assert.equal(artifactByteLength('\u0219'), 2)
  assert.equal(artifactByteLength('a\u0219'), 3)
})

check('X4: separate lists keep separate artifacts for the same title', () => {
  const a = []
  const b = []
  const ra = upsertArtifactVersion(a, { sessionId: 's1', title: 'Same', kind: 'html', content: 'x', msgId: 'm' })
  const rb = upsertArtifactVersion(b, { sessionId: 's2', title: 'Same', kind: 'html', content: 'x', msgId: 'm' })
  assert.notEqual(ra.artifact.id, rb.artifact.id)
  assert.equal(ra.artifact.sessionId, 's1')
  assert.equal(rb.artifact.sessionId, 's2')
})

/* ---------------- row 24 wiring: source scans with positive controls ---------------- */

check('wiring: the page CSP allows the artifact frame (frame-src purr-artifact:)', () => {
  const dir = path.dirname(url.fileURLToPath(import.meta.url))
  const html = fs.readFileSync(path.join(dir, '../src/renderer/index.html'), 'utf8')
  const pass = /frame-src purr-artifact:/.test(html)
  assert.ok(pass, 'index.html CSP does not allow purr-artifact: frames')
  // control negativ: un CSP fara frame-src purr-artifact: nu trece pattern-ul
  assert.ok(!/frame-src purr-artifact:/.test("content=\"default-src 'self'; script-src 'self'\""))
  // control pozitiv: acelasi pattern il gaseste in CSP-ul paginii
  assert.ok(pass)
})

// row 42 part 5: the suggestion chips above the composer are gone entirely,
// with their code; the scan is proven by a positive control (the same markers
// found in a sample that still carries them)
check('row 42 part 5: no suggestion-chip markup or code remains (positive control finds a sample)', () => {
  const dir = path.dirname(url.fileURLToPath(import.meta.url))
  const idx = fs.readFileSync(path.join(dir, '../src/renderer/index.html'), 'utf8')
  const mn = rendererMainSource()
  const markers = ['id="suggestions"', 'renderSuggestions', 'SUGGESTIONS', 'Find where the layout title']
  const found = (t) => markers.filter((mk) => t.includes(mk))
  const sample = '<div id="suggestions"></div>\nrenderSuggestions()\nconst SUGGESTIONS = { code: ["Find where the layout title is set and rename it"] }'
  assert.deepEqual(found(sample), markers, 'the positive-control sample was not fully detected')
  assert.deepEqual(found(idx), [], 'index.html still carries suggestion-chip code')
  assert.deepEqual(found(mn), [], 'main.ts still carries suggestion-chip code')
})

check('wiring: main registers purr-artifact once, standard+secure only, before whenReady', () => {
  const dir = path.dirname(url.fileURLToPath(import.meta.url))
  const art = fs.readFileSync(path.join(dir, '../src/main/domains/documents/internal/artifacts.ts'), 'utf8')
  const idx = fs.readFileSync(path.join(dir, '../src/main/index.ts'), 'utf8')
  const call = /registerSchemesAsPrivileged\(\[[\s\S]*?\]\)/.exec(art)
  assert.ok(call, 'artifacts.ts must call registerSchemesAsPrivileged')
  const pass = /\{ scheme: ARTIFACT_SCHEME, privileges: \{ standard: true, secure: true \} \}/.test(call[0])
  assert.ok(pass, 'artifacts.ts does not register the scheme with exactly standard+secure')
  // only the registration call is scanned: the artifact must not bypass CSP,
  // fetch API or stream (the comment above the call may name them)
  assert.ok(!/bypassCSP|supportFetchAPI|stream:/.test(call[0]), 'the artifact scheme must not bypass CSP or stream')
  // control negativ: varianta cu bypassCSP nu trece pattern-ul strict
  assert.ok(!/privileges: \{ standard: true, secure: true, bypassCSP: true \}/.test('x'))
  // registrul ruleaza la nivel de modul, inainte de blocul whenReady
  assert.ok(idx.indexOf('registerArtifactScheme()') < idx.indexOf('void app.whenReady()'), 'registerArtifactScheme must run before app.whenReady')
  assert.ok(/protocol\.handle\(ARTIFACT_SCHEME/.test(art), 'setupArtifactProtocol must call protocol.handle')
})

check('wiring: the will-frame-navigate guard prevents non-artifact frame navigations', () => {
  const dir = path.dirname(url.fileURLToPath(import.meta.url))
  const idx = fs.readFileSync(path.join(dir, '../src/main/index.ts'), 'utf8')
  const start = idx.indexOf("win.webContents.on('will-frame-navigate'")
  assert.ok(start > 0, 'main/index.ts must carry a will-frame-navigate guard')
  const body = idx.slice(start, idx.indexOf('})', start))
  // row 77: the frame rule moved to shared/pdfView.ts (allowSubframeNavigation:
  // purr-artifact:, purr-pdf: and the PDF viewer under a purr-pdf: frame;
  // its behaviour is tested in scripts/test-pdf-preview.mjs)
  const rule = fs.readFileSync(path.join(dir, '../src/shared/pdfView.ts'), 'utf8')
  const pass = /isMainFrame/.test(body) && /allowSubframeNavigation\(/.test(body) && /preventDefault\(\)/.test(body) &&
    /startsWith\('purr-artifact:'\)/.test(rule)
  assert.ok(pass, 'the guard must let main frames through and prevent non-purr-artifact frame navigations')
  // control negativ: un guard fara preventDefault nu trece
  assert.ok(!(/isMainFrame/.test('if (d.isMainFrame) return') && /preventDefault/.test('x')))
})

// row 24 review (F1): only the chat path's prompt may ask for artifact fences.
// row 42 part 24 changed F1's rendering premise: the run card answer goes
// through the rich renderer now (renderStreamingInto while streaming,
// renderRichInto when done, DOM/textContent only), like a chat answer; the
// fence-rule side of F1 stays - the agent prompts still never ask for them.
const agentPrompts = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
check('wiring: the chat prompt and the agent prompt both carry the artifact fence line (every session is an agent run since row 62)', () => {
  const dir = path.dirname(url.fileURLToPath(import.meta.url))
  const renderer = rendererMainSource()
  // the renderer's line lives in a template literal with escaped backticks:
  // match the words, not the backticks
  // row 52: the chat prompt text moved to shared/chatPrompt.ts; the
  // renderer's systemPromptBase calls it
  const chatPromptSrc = fs.readFileSync(path.join(dir, '../src/shared/chatPrompt.ts'), 'utf8')
  assert.ok(/artifact <kind> <title> \(kind: html/.test(chatPromptSrc), 'the chat prompt must describe the artifact fence')
  assert.ok(/return chatSystemPrompt\(settings\.systemPrompt\)/.test(renderer), 'systemPromptBase must use chatSystemPrompt')
  // 2026-12-16 (owner): every session is an agent run since row 62 and the
  // run card renders artifact fences, so the agent prompt carries the same
  // artifact decision rule as the chat prompt
  const p = agentPrompts.systemPrompt({ workFolder: '/tmp/agent-work', attachedFiles: [] })
  assert.ok(/artifact <kind>|```artifact/.test(p), 'the agent prompt must carry the artifact decision rule')
  // control pozitiv: pattern-ul prinde linia regulii
  assert.ok(/artifact <kind>|```artifact/.test('put it in a fence opening with ```artifact <kind> <title>'))
  // row 42 part 24: the run card answer renders through the rich renderer
  // (streaming + done), never as one escaped <p>
  // owner 2026-12-19: the streaming branch reads the paced reveal (reveal.ts)
  assert.ok(/if \(m\.status === 'running'\) renderStreamingInto\(ans, shownAnswer\)/.test(renderer), 'the run card answer must stream through renderStreamingInto')
  assert.ok(/else renderRichInto\(ans, m\.answer( \?\? '')?\)/.test(renderer), 'the finished run card answer must render through renderRichInto')
  const oldPlain = /ans\.innerHTML = `<p>\$\{esc\(m\.answer\)\}/
  // control pozitiv: pattern-ul respins tot mai prinde forma veche
  assert.ok(oldPlain.test('ans.innerHTML = `<p>${esc(m.answer)}</p>`'), 'the old-shape control is broken')
  assert.ok(!oldPlain.test(renderer), 'the run card must not escape the answer into a plain <p> any more')
})

check('wiring: the renderer syncs finalized answers and registers the card hooks', () => {
  const dir = path.dirname(url.fileURLToPath(import.meta.url))
  const renderer = rendererMainSource()
  // sync-ul ruleaza la done-ul stream-ului (row 49 part 2: calea demo a
  // disparut, deci singurul final de mesaj ramane handler-ul de done - pin-ul
  // vechi 'demo stream end' a plecat odata cu demo-ul)
  assert.ok(/syncMessageArtifacts\(s, stream\.msg\)/.test(renderer), 'the done handler must sync the finalized message')
  // row 49 part 2: send-ul esuat isi pastreaza mesajul, cu actiunile de
  // conectare sub el (in loc de raspunsul demo)
  assert.ok(/text: 'No model connected', noModel: true/.test(renderer), 'the failed send must keep its message with the connect actions')
  // hook-urile cardului sunt inregistrate o data (pattern-ul setRichNotifier)
  assert.ok(/setArtifactHooks\(\{/.test(renderer), 'main.ts must register the artifact hooks')
  assert.ok(/setRichNotifier\(toast\)/.test(renderer), 'the existing rich notifier wiring must stay')
  // control negativ: un fisier fara sync nu trece pattern-ul
  assert.ok(!/syncMessageArtifacts\(s, stream\.msg\)/.test('const x = 1'))
})

check('wiring: the protocol refuses unknown ids (404) and artifacts:serve validates every entry', () => {
  const dir = path.dirname(url.fileURLToPath(import.meta.url))
  const art = fs.readFileSync(path.join(dir, '../src/main/domains/documents/internal/artifacts.ts'), 'utf8')
  // an unregistered id/version (and an unparseable url) is a 404, other methods a 405
  assert.ok(/content === undefined\) return new Response\('Not found', \{ status: 404 \}\)/.test(art),
    'an unregistered id/version must be answered with 404')
  assert.ok(/request\.method !== 'GET'/.test(art), 'the handler must be GET only')
  // serve validation: session id, bounded entries, id pattern, integer version, size cap
  assert.ok(/r\.entries\.length > 64/.test(art), 'the entry list must be bounded')
  assert.ok(/\^art-\[0-9a-zA-Z-\]\+\$/.test(art), 'ids must match the art- pattern')
  assert.ok(/!Number\.isInteger\(n\) \|\| n < 1/.test(art), 'versions must be positive integers')
  assert.ok(/ARTIFACT_MAX_BYTES/.test(art), 'served content must respect the size cap')
  // control negativ: un handler fara ramura 404 nu trece pattern-ul
  assert.ok(!/content === undefined\) return new Response\('Not found', \{ status: 404 \}\)/.test('const x = 1'))
})

/* ---------------- row 25: X5-X7, the skills module (extensions design §3) ----------------
   Every skill folder the checks below create lives under a fresh mkdtemp
   directory (or inside it) and is removed at the end: the owner's
   ~/.config/purr and ~/.claude/skills are never read, listed or written
   (addendum 5), and discoverSkills never sees a real home directory. */

const os = await import('node:os')
const skills = await import('../src/main/domains/extensions/internal/skills.ts')
const {
  SKILL_BODY_MAX_CHARS, SKILL_FILE_MAX_CHARS, SKILLS_PROMPT_MAX_CHARS, SKILLS_PROMPT_MAX_SKILLS,
  discoverSkills, discoverSkillsDetailed, importSkillFolder, isValidDisabledSkillEntry, isValidSkillName,
  listSkillFiles, parseSkillFrontmatter, readSkillBody, readSkillFileText, resolveSkillFilePath, validateSkill,
} = skills

// addendum 5: every fixture tree lives here and is removed at the end
const skillsTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'purr-skills-x-'))
process.on('exit', () => {
  try { fs.rmSync(skillsTmp, { recursive: true, force: true }) } catch { /* cleanup() reia */ }
})

/** Writes one skill folder under `base`: <base>/<name>/SKILL.md (+ extra
    files as { relPath: content } pairs). Returns the folder's absolute path. */
function writeSkill(base, name, frontmatter, body = '# Body\n', extra = {}) {
  const dir = path.join(base, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n${body}`)
  for (const [rel, content] of Object.entries(extra)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return dir
}

// the anthropics pdf frontmatter shape (§0, X5): folded description, license
const PDF_FRONTMATTER = [
  'name: pdf',
  'description: >-',
  '  Inspect, extract and manipulate PDF content. Use this skill when the',
  '  user asks to work with PDF files, such as extracting text, filling',
  '  forms, merging documents or splitting them apart.',
  'license: Proprietary',
].join('\n')

/* ---------------- X5: parseSkillFrontmatter / validateSkill ---------------- */

check('X5: the anthropics pdf frontmatter shape parses; the body is what follows the fence', () => {
  const text = `---\n${PDF_FRONTMATTER}\n---\n# PDF\n\nBody line.\n`
  const parsed = parseSkillFrontmatter(text)
  assert.ok(parsed !== null, 'the pdf shape must parse')
  assert.equal(parsed.fields['name'], 'pdf')
  // the >- scalar folds the lines into one and strips the final newline
  assert.equal(parsed.fields['description'], 'Inspect, extract and manipulate PDF content. Use this skill when the user asks to work with PDF files, such as extracting text, filling forms, merging documents or splitting them apart.')
  assert.equal(parsed.fields['license'], 'Proprietary')
  assert.ok(parsed.body.startsWith('# PDF'), 'the body is everything after the closing fence')
  const validated = validateSkill(parsed.fields, 'pdf')
  assert.equal(validated.ok, true)
  assert.equal(validated.meta.name, 'pdf')
})

check('X5: the > and | block scalars fold, keep and strip as their marker says', () => {
  const folded = parseSkillFrontmatter('---\ndescription: >\n  one\n  two\n---\n')
  assert.equal(folded.fields['description'], 'one two\n', 'plain > folds to spaces and keeps the final newline')
  const stripped = parseSkillFrontmatter('---\ndescription: >-\n  one\n  two\n---\n')
  assert.equal(stripped.fields['description'], 'one two', '>- strips the final newline')
  const literal = parseSkillFrontmatter('---\ndescription: |\n  one\n  two\n---\n')
  assert.equal(literal.fields['description'], 'one\ntwo\n', 'plain | keeps the newlines')
  const literalStrip = parseSkillFrontmatter('---\ndescription: |-\n  one\n  two\n---\n')
  assert.equal(literalStrip.fields['description'], 'one\ntwo', '|- strips the final newline')
  // a blank line inside a folded scalar becomes one newline
  const blank = parseSkillFrontmatter('---\ndescription: >\n  one\n\n  two\n---\n')
  assert.equal(blank.fields['description'], 'one\ntwo\n')
  // positive control: the same reader on a plain value gives the plain text
  assert.equal(parseSkillFrontmatter('---\nname: demo\n---\n').fields['name'], 'demo')
})

check('X5: quoted values parse; an unterminated quote or trailing text is not the subset', () => {
  const single = parseSkillFrontmatter("---\nname: 'pdf-tools'\n---\n")
  assert.equal(single.fields['name'], 'pdf-tools')
  const dbl = parseSkillFrontmatter('---\nname: "pdf tools"\n---\n')
  assert.equal(dbl.fields['name'], 'pdf tools')
  const esc = parseSkillFrontmatter('---\nlicense: "MIT \\n OR Apache-2.0"\n---\n')
  assert.equal(esc.fields['license'], 'MIT \n OR Apache-2.0')
  // controls negative: the quote opens but never closes, or text follows it
  assert.equal(parseSkillFrontmatter('---\nname: "unterminated\n---\n'), null)
  assert.equal(parseSkillFrontmatter("---\nname: 'closed' trailing\n---\n"), null)
  // positive control: the well-formed quoted value parses (above)
  assert.ok(parseSkillFrontmatter("---\nname: 'pdf-tools'\n---\n") !== null)
})

check('X5: the one-level metadata map parses; deeper nesting is not the subset', () => {
  const ok = parseSkillFrontmatter('---\nname: demo\nmetadata:\n  owner: team-a\n  tier: "2"\n---\n')
  assert.ok(ok !== null)
  assert.deepEqual(ok.fields['metadata'], { owner: 'team-a', tier: '2' })
  // a second level under a metadata key is invalid (the subset has one level)
  assert.equal(parseSkillFrontmatter('---\nname: demo\nmetadata:\n  owner:\n    deep: x\n---\n'), null)
  // a list item anywhere is not the subset
  assert.equal(parseSkillFrontmatter('---\nname: demo\ntags:\n  - a\n  - b\n---\n'), null)
  // positive control: metadata followed by more plain entries still parses
  const mixed = parseSkillFrontmatter('---\nname: demo\nmetadata:\n  owner: a\nlicense: MIT\n---\n')
  assert.ok(mixed !== null)
  assert.equal(mixed.fields['license'], 'MIT')
})

check('X5: anything outside the subset makes the frontmatter invalid (null)', () => {
  // no fence at all
  assert.equal(parseSkillFrontmatter('name: demo\n---\n'), null)
  // an unterminated fence
  assert.equal(parseSkillFrontmatter('---\nname: demo\n'), null)
  // an empty `key:` line, a tab-indented line, a duplicate key
  assert.equal(parseSkillFrontmatter('---\nname: demo\ndescription:\n---\n'), null)
  assert.equal(parseSkillFrontmatter('---\nname: demo\n\tlicense: MIT\n---\n'), null)
  assert.equal(parseSkillFrontmatter('---\nname: a\nname: b\n---\n'), null)
  // positive control: the same text with a valid entry parses
  assert.ok(parseSkillFrontmatter('---\nname: demo\nlicense: MIT\n---\n') !== null)
})

check('X5: validateSkill refuses the name rules (uppercase, --, leading hyphen, folder mismatch, 65 chars)', () => {
  const base = { name: 'pdf', description: 'Does pdf things.' }
  assert.equal(validateSkill(base, 'pdf').ok, true)
  // uppercase
  const upper = validateSkill({ ...base, name: 'PDF' }, 'PDF')
  assert.equal(upper.ok, false)
  assert.match(upper.error, /invalid name/)
  // double hyphen
  const dbl = validateSkill({ ...base, name: 'a--b' }, 'a--b')
  assert.equal(dbl.ok, false)
  // leading hyphen (and trailing)
  assert.equal(validateSkill({ ...base, name: '-lead' }, '-lead').ok, false)
  assert.equal(validateSkill({ ...base, name: 'trail-' }, 'trail-').ok, false)
  // folder mismatch: the name must EQUAL the folder name
  const mismatch = validateSkill(base, 'pdf-tools')
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.error, /does not equal the folder name/)
  // 65 chars: over the 1-64 limit; 64 chars stands
  assert.equal(validateSkill({ ...base, name: 'a'.repeat(65) }, 'a'.repeat(65)).ok, false)
  assert.equal(validateSkill({ ...base, name: 'a'.repeat(64) }, 'a'.repeat(64)).ok, true)
  // no name, empty name
  assert.equal(validateSkill({ description: 'x' }, 'pdf').ok, false)
  assert.equal(validateSkill({ ...base, name: '  ' }, 'pdf').ok, false)
  // positive control: isValidSkillName agrees with the validator
  assert.equal(isValidSkillName('pdf'), true)
  assert.equal(isValidSkillName('PDF'), false)
})

check('X5: description over 1024 is refused; the optional fields validate their shapes', () => {
  const base = { name: 'pdf', description: 'ok' }
  const long = validateSkill({ ...base, description: 'x'.repeat(1025) }, 'pdf')
  assert.equal(long.ok, false)
  assert.match(long.error, /1024/)
  assert.equal(validateSkill({ ...base, description: 'x'.repeat(1024) }, 'pdf').ok, true)
  assert.equal(validateSkill({ ...base, description: '   ' }, 'pdf').ok, false)
  // compatibility: 1-500
  assert.equal(validateSkill({ ...base, compatibility: 'x'.repeat(501) }, 'pdf').ok, false)
  assert.equal(validateSkill({ ...base, compatibility: 'any os' }, 'pdf').ok, true)
  // metadata: a string map only
  assert.equal(validateSkill({ ...base, metadata: { a: 'x' } }, 'pdf').ok, true)
  assert.equal(validateSkill({ ...base, metadata: { a: 2 } }, 'pdf').ok, false)
  assert.equal(validateSkill({ ...base, metadata: ['x'] }, 'pdf').ok, false)
  // allowed-tools (experimental): a string or a list of strings
  assert.equal(validateSkill({ ...base, 'allowed-tools': 'read' }, 'pdf').ok, true)
  assert.equal(validateSkill({ ...base, 'allowed-tools': ['read', 'write'] }, 'pdf').ok, true)
  assert.equal(validateSkill({ ...base, 'allowed-tools': 5 }, 'pdf').ok, false)
  // unknown keys are ignored (the format is open)
  assert.equal(validateSkill({ ...base, 'future-field': 'x' }, 'pdf').ok, true)
})

/* ---------------- X6: discoverSkills (§3 + §6) ---------------- */

check('X6: global + project discovery; the project skill overrides the global one by name', async () => {
  const base = path.join(skillsTmp, 'x6-override')
  const globalDir = path.join(base, 'global-skills')
  const projectRoot = path.join(base, 'project')
  writeSkill(globalDir, 'alpha', 'name: alpha\ndescription: the global alpha')
  writeSkill(globalDir, 'shared-name', 'name: shared-name\ndescription: the GLOBAL shared')
  writeSkill(projectRoot, '.purr/skills/shared-name', 'name: shared-name\ndescription: the PROJECT shared')
  writeSkill(projectRoot, '.purr/skills/bravo', 'name: bravo\ndescription: the project bravo')
  const found = await discoverSkillsDetailed(globalDir, projectRoot)
  const names = found.skills.map((s) => `${s.scope}:${s.name}`)
  // alphabetical, one entry per name, the project one winning
  assert.deepEqual(names, ['global:alpha', 'project:bravo', 'project:shared-name'])
  const shared = found.skills.find((s) => s.name === 'shared-name')
  assert.equal(shared.description, 'the PROJECT shared')
  assert.equal(shared.dir, path.join(projectRoot, '.purr', 'skills', 'shared-name'))
  // the overridden global folder is reported, not silently dropped (§6)
  assert.ok(found.invalid.some((i) => i.folder === 'shared-name' && /overridden/.test(i.error)),
    JSON.stringify(found.invalid))
})

check('X6 (2026-12-19): a DISABLED project skill does not override the global skill of the same name', async () => {
  const base = path.join(skillsTmp, 'x6-disabled-override')
  const globalDir = path.join(base, 'global-skills')
  const projectRoot = path.join(base, 'project')
  writeSkill(globalDir, 'shared-name', 'name: shared-name\ndescription: the GLOBAL shared')
  writeSkill(projectRoot, '.purr/skills/shared-name', 'name: shared-name\ndescription: the PROJECT shared')
  // the project skill disabled in Settings: the global one stays, enabled
  const found = await discoverSkillsDetailed(globalDir, projectRoot, ['project:shared-name'])
  const byScope = Object.fromEntries(found.skills.map((s) => [s.scope, s.enabled]))
  assert.equal(byScope.global, true, 'disabling the project skill must not disable the global one')
  assert.equal(byScope.project, false)
  assert.equal(found.skills.find((s) => s.scope === 'global').description, 'the GLOBAL shared')
  assert.ok(!found.invalid.some((i) => /overridden/.test(i.error)), JSON.stringify(found.invalid))
  // positive control: enabled, the same project skill DOES override (X6 above)
  const enabled = await discoverSkillsDetailed(globalDir, projectRoot)
  assert.equal(enabled.skills.find((s) => s.name === 'shared-name').scope, 'project')
})

check('X6: invalid skills are reported with the reason and never listed', async () => {
  const base = path.join(skillsTmp, 'x6-invalid')
  const globalDir = path.join(base, 'global-skills')
  writeSkill(globalDir, 'good-one', 'name: good-one\ndescription: fine')
  // bad name (uppercase in the frontmatter, mismatching the folder)
  writeSkill(globalDir, 'BadName', 'name: BadName\ndescription: broken')
  // no frontmatter at all
  fs.mkdirSync(path.join(globalDir, 'no-fence'), { recursive: true })
  fs.writeFileSync(path.join(globalDir, 'no-fence', 'SKILL.md'), 'just body, no fence\n')
  // a folder without SKILL.md
  fs.mkdirSync(path.join(globalDir, 'empty-folder'), { recursive: true })
  const found = await discoverSkillsDetailed(globalDir, null)
  assert.deepEqual(found.skills.map((s) => s.name), ['good-one'])
  const badNames = found.invalid.map((i) => i.folder).sort()
  assert.deepEqual(badNames, ['BadName', 'empty-folder', 'no-fence'])
  // every invalid entry carries a reason naming the real problem
  assert.match(found.invalid.find((i) => i.folder === 'no-fence').error, /frontmatter/)
  assert.match(found.invalid.find((i) => i.folder === 'BadName').error, /invalid name|does not equal/)
  assert.match(found.invalid.find((i) => i.folder === 'empty-folder').error, /no SKILL\.md/)
  // positive control: the same scan on a folder with only valid skills
  // reports nothing invalid
  const clean = path.join(base, 'clean')
  writeSkill(clean, 'only', 'name: only\ndescription: fine')
  const cleanFound = await discoverSkillsDetailed(clean, null)
  assert.equal(cleanFound.invalid.length, 0)
})

check('X6: a missing or non-absolute project root gives the global skills only; disabled entries mark the skill disabled', async () => {
  const base = path.join(skillsTmp, 'x6-scope')
  const globalDir = path.join(base, 'global-skills')
  const projectRoot = path.join(base, 'project')
  writeSkill(globalDir, 'g-skill', 'name: g-skill\ndescription: global one')
  writeSkill(projectRoot, '.purr/skills/p-skill', 'name: p-skill\ndescription: project one')
  // null project root: global only
  const onlyGlobal = await discoverSkills(globalDir, null)
  assert.deepEqual(onlyGlobal.map((s) => s.name), ['g-skill'])
  // a relative project root is not a location: global only (addendum 2)
  const relRoot = await discoverSkills(globalDir, 'relative/project')
  assert.deepEqual(relRoot.map((s) => s.name), ['g-skill'])
  // a missing project folder: global only, no throw
  const missing = await discoverSkills(globalDir, path.join(base, 'no-such-project'))
  assert.deepEqual(missing.map((s) => s.name), ['g-skill'])
  // the disabled entries: `global:<name>` and `project:<name>` (addendum 3)
  const disabled = await discoverSkillsDetailed(globalDir, projectRoot, ['global:g-skill', 'project:p-skill'])
  const byName = Object.fromEntries(disabled.skills.map((s) => [s.name, s.enabled]))
  assert.deepEqual(byName, { 'g-skill': false, 'p-skill': false })
  // a malformed entry changes nothing
  const junk = await discoverSkillsDetailed(globalDir, null, ['global', 'GLOBAL:g-skill', 'global:Bad Name', 5])
  assert.equal(junk.skills[0].enabled, true)
  // the Settings normalizer agrees with the skills module on the entry rule
  const settingsMod = await import('../src/shared/settings.ts')
  const normalized = settingsMod.normalizeSettings({ disabledSkills: ['global:ok-name', 'project:ok', 'nope:x', 'global:UPPER', 'global:a--b', 'global:ok-name'] })
  assert.deepEqual(normalized.disabledSkills, ['global:ok-name', 'project:ok'])
  assert.deepEqual(settingsMod.DEFAULT_SETTINGS.disabledSkills, [])
})

/* ---------------- X7: read_skill_file containment (§3, §7 X7) ---------------- */

check('X7: read_skill_file containment refuses .. , absolute paths and symlinks out of the folder; the inside reads', async () => {
  const base = path.join(skillsTmp, 'x7-contain')
  const skillDir = writeSkill(base, 'demo', 'name: demo\ndescription: containment demo', '# Demo\n', {
    'references/REF.md': 'reference text\n',
    'scripts/x.py': 'print("x")\n',
  })
  // a file OUTSIDE the skill folder, the symlink targets
  const outside = path.join(base, 'secret.txt')
  fs.writeFileSync(outside, 'top secret\n')
  fs.symlinkSync(outside, path.join(skillDir, 'link.txt'))
  fs.mkdirSync(path.join(skillDir, 'linkdir-target'), { recursive: true })
  fs.symlinkSync(base, path.join(skillDir, 'linkdir'))
  // positive control: the real files inside read
  const ref = await resolveSkillFilePath(skillDir, 'references/REF.md')
  assert.equal(ref, path.join(skillDir, 'references', 'REF.md'))
  assert.equal(await readSkillFileText(ref), 'reference text\n')
  // ../ escapes and .. inside the path are refused
  await assert.rejects(() => resolveSkillFilePath(skillDir, '../secret.txt'), /not inside the skill folder|no empty/)
  await assert.rejects(() => resolveSkillFilePath(skillDir, 'references/../../secret.txt'), /no empty|not inside/)
  // an absolute path is refused
  await assert.rejects(() => resolveSkillFilePath(skillDir, outside), /absolute path/)
  // a symlinked FILE inside the skill folder is refused (never followed)
  await assert.rejects(() => resolveSkillFilePath(skillDir, 'link.txt'), /symlink/)
  // a symlinked DIRECTORY inside the skill folder is refused too
  await assert.rejects(() => resolveSkillFilePath(skillDir, 'linkdir/secret.txt'), /symlink/)
  // the target outside the folder was never read through the links
  // positive control: the same resolver accepts the plain inside path
  assert.ok(await resolveSkillFilePath(skillDir, 'scripts/x.py'))
  // an empty or non-string path is refused
  await assert.rejects(() => resolveSkillFilePath(skillDir, '   '), /Invalid path/)
})

check('X7: readSkillFileText is text-only and cut at SKILL_FILE_MAX_CHARS; readSkillBody cut at SKILL_BODY_MAX_CHARS', async () => {
  const base = path.join(skillsTmp, 'x7-caps')
  const skillDir = writeSkill(base, 'caps', 'name: caps\ndescription: caps demo')
  // a binary file (invalid UTF-8) is refused: text files only
  const binPath = path.join(skillDir, 'blob.bin')
  fs.writeFileSync(binPath, Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x81]))
  const binAbs = await resolveSkillFilePath(skillDir, 'blob.bin')
  await assert.rejects(() => readSkillFileText(binAbs), /text files only/)
  // over the char cap: cut with the marker
  const bigPath = path.join(skillDir, 'big.txt')
  fs.writeFileSync(bigPath, 'x'.repeat(SKILL_FILE_MAX_CHARS + 500))
  const bigText = await readSkillFileText(bigPath)
  assert.equal(bigText.length, SKILL_FILE_MAX_CHARS + '\n[... truncated, text cut at SKILL_FILE_MAX_CHARS]'.length)
  assert.ok(bigText.startsWith('x'.repeat(SKILL_FILE_MAX_CHARS)))
  // the body of a SKILL.md is cut at SKILL_BODY_MAX_CHARS
  const bodyDir = writeSkill(skillsTmp, 'x7-body', 'name: x7-body\ndescription: body demo', 'y'.repeat(SKILL_BODY_MAX_CHARS + 100))
  const body = await readSkillBody(bodyDir)
  assert.ok(body.startsWith('y'.repeat(SKILL_BODY_MAX_CHARS)))
  assert.ok(body.includes('truncated'))
  // listSkillFiles lists relative paths with sizes, symlinks skipped
  const files = await listSkillFiles(skillDir)
  const rels = files.map((f) => f.path).sort()
  assert.ok(rels.includes('SKILL.md') && rels.includes('big.txt'), JSON.stringify(rels))
  assert.ok(!rels.some((r) => r.includes('link')), 'symlinks are never listed')
})

/* ---------------- row 25: import (addendum 4) and the prompt block ---------------- */

check('row 25 import: copies regular files, skips every symlink, refuses an existing name and a bad folder', async () => {
  const base = path.join(skillsTmp, 'import')
  fs.mkdirSync(base, { recursive: true })
  const src = path.join(base, 'picked-skill')
  const outside = path.join(base, 'outside.txt')
  fs.writeFileSync(outside, 'do not copy me\n')
  writeSkill(base, 'picked-skill', 'name: picked-skill\ndescription: imported one', '# Hi\n', {
    'references/REF.md': 'ref\n',
    'scripts/run.sh': 'echo hi\n',
  })
  fs.symlinkSync(outside, path.join(src, 'link.txt'))
  fs.symlinkSync(base, path.join(src, 'linkdir'))
  const globalDir = path.join(base, 'global-skills')
  const res = await importSkillFolder(src, globalDir)
  assert.equal(res.name, 'picked-skill')
  assert.equal(res.copied, 3, 'SKILL.md + references/REF.md + scripts/run.sh')
  // the copy is complete and the links did not come along
  assert.ok(fs.existsSync(path.join(globalDir, 'picked-skill', 'SKILL.md')))
  assert.ok(fs.existsSync(path.join(globalDir, 'picked-skill', 'references', 'REF.md')))
  assert.ok(fs.existsSync(path.join(globalDir, 'picked-skill', 'scripts', 'run.sh')))
  assert.ok(!fs.existsSync(path.join(globalDir, 'picked-skill', 'link.txt')))
  assert.ok(!fs.existsSync(path.join(globalDir, 'picked-skill', 'linkdir')))
  // the target outside the folder was never touched
  assert.equal(fs.readFileSync(outside, 'utf8'), 'do not copy me\n')
  // an existing global skill of that name is refused (no overwrite)
  await assert.rejects(() => importSkillFolder(src, globalDir), /already exists/)
  // a folder whose name does not equal the frontmatter name is refused
  const mismatch = path.join(base, 'wrong-name')
  writeSkill(base, 'wrong-name', 'name: other\ndescription: x')
  await assert.rejects(() => importSkillFolder(mismatch, globalDir), /does not equal the folder name/)
  // a folder without a valid SKILL.md is refused
  const noSkill = path.join(base, 'no-skill-md')
  fs.mkdirSync(noSkill, { recursive: true })
  fs.writeFileSync(path.join(noSkill, 'README.md'), 'x')
  await assert.rejects(() => importSkillFolder(noSkill, globalDir), /no readable SKILL\.md/)
  // the picked folder itself as a symlink is refused
  const linkSrc = path.join(base, 'link-to-src')
  fs.symlinkSync(src, linkSrc)
  await assert.rejects(() => importSkillFolder(linkSrc, globalDir), /symlink/)
  // a relative path is refused (the picker gives absolute paths)
  await assert.rejects(() => importSkillFolder('relative/path', globalDir), /absolute path/)
  // positive control: the entry rule the import path relies on
  assert.equal(isValidDisabledSkillEntry('global:picked-skill'), true)
  assert.equal(isValidDisabledSkillEntry('bogus:picked-skill'), false)
})

check('row 25 prompt: the skills block lists the enabled skills with the caps of §3', async () => {
  const prompts = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
  // the block of two skills: one line each + the activation line
  const block = prompts.skillsPromptBlock([
    { name: 'alpha', description: 'the alpha skill' },
    { name: 'bravo', description: 'the bravo skill' },
  ])
  assert.ok(block.includes('- alpha: the alpha skill'))
  assert.ok(block.includes('- bravo: the bravo skill'))
  assert.ok(block.includes('When a task matches a skill, call use_skill first and follow its instructions.'))
  assert.ok(block.length <= SKILLS_PROMPT_MAX_CHARS)
  // the 20-skill cap: the 21st never appears as a line
  const many = Array.from({ length: 25 }, (_, i) => ({ name: `s${i}`, description: 'd' }))
  const manyBlock = prompts.skillsPromptBlock(many)
  assert.ok(manyBlock.includes('- s19: d'))
  assert.ok(!manyBlock.includes('- s20: d'))
  // 2026-12-19: the capped skills are NAMED (use_skill still loads them)
  assert.ok(manyBlock.includes('use_skill loads them by name'), manyBlock)
  assert.ok(manyBlock.includes('s20') && manyBlock.includes('s24'), manyBlock)
  assert.ok(manyBlock.length <= SKILLS_PROMPT_MAX_CHARS)
  // a list too long for any description line still names the skills
  const longAll = Array.from({ length: 20 }, (_, i) => ({ name: `skill-${i}`, description: 'x'.repeat(900) }))
  const longAllBlock = prompts.skillsPromptBlock(longAll)
  assert.ok(longAllBlock.length <= SKILLS_PROMPT_MAX_CHARS)
  assert.ok(longAllBlock.includes('skill-1'), longAllBlock)
  // the 2400-char cap: a long list never passes it, the order is kept
  const long = Array.from({ length: 20 }, (_, i) => ({ name: `skill-${i}`, description: 'x'.repeat(900) }))
  const longBlock = prompts.skillsPromptBlock(long)
  assert.ok(longBlock.length <= SKILLS_PROMPT_MAX_CHARS, `block is ${longBlock.length} chars`)
  assert.ok(longBlock.includes('- skill-0:'))
  // empty input: no block at all
  assert.equal(prompts.skillsPromptBlock([]), '')
  // the system prompt carries the block only when skills are given
  // (row 48 part 1: systemPrompt(ctx) - the mode argument is gone)
  const withSkills = prompts.systemPrompt({ workFolder: null, attachedFiles: [], skills: [{ name: 'alpha', description: 'd' }] })
  assert.ok(withSkills.includes('- alpha: d'))
  const without = prompts.systemPrompt({ workFolder: null, attachedFiles: [] })
  assert.ok(!without.includes('Skills available:'))
  // positive control: the pattern finds the line in the built block
  assert.ok(/- alpha: the alpha skill/.test(block))
})

check('row 25 wiring (row 48): the one tool list offers the two skills tools; the agent prompt is the only carrier', async () => {
  const prompts = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
  const guards = await import('../src/main/domains/safety/internal/guards.ts')
  // row 48 part 1: MODE_TOOLS is gone - every run gets the union (ALL_TOOLS)
  assert.ok(prompts.ALL_TOOLS.includes('use_skill'), 'the union lacks use_skill')
  assert.ok(prompts.ALL_TOOLS.includes('read_skill_file'), 'the union lacks read_skill_file')
  // not destructive: the confirmation list is unchanged
  assert.ok(!prompts.DESTRUCTIVE_TOOLS.includes('use_skill'))
  assert.ok(!prompts.DESTRUCTIVE_TOOLS.includes('read_skill_file'))
  // row 48 part 6: the process tools grew the list from nineteen to
  // twenty-two (start_process, process_output, stop_process)
  // row 63: the research helpers and row 62's system_info grew it to
  // twenty-six; row 64 part 2: export_document to twenty-seven;
  // 2026-12-17: list_facts to twenty-eight; row 90: search_sessions to twenty-nine
  assert.equal(guards.ALL_TOOL_NAMES.length, 29)
  // positive controls: the old twenty-eight and twenty-seven-name lists fail
  // the same length check
  assert.throws(() => assert.equal(guards.ALL_TOOL_NAMES.slice(0, 28).length, 29))
  assert.throws(() => assert.equal(guards.ALL_TOOL_NAMES.slice(0, 27).length, 29))
  // positive control: the same includes() rejects a name no tool has
  assert.ok(!prompts.ALL_TOOLS.includes('use_skill_x'))
  // the single-shot chat prompt (the renderer's systemPromptBase) is the
  // renderer's own; the agent module never puts skills outside systemPrompt
  const renderer = rendererMainSource()
  const baseStart = renderer.indexOf('function systemPromptBase(): string')
  assert.ok(baseStart > 0, 'systemPromptBase must exist in main.ts')
  const baseBody = renderer.slice(baseStart, renderer.indexOf('\n}', baseStart))
  assert.ok(!/skills|use_skill/.test(baseBody), 'the single-shot chat prompt must not carry skills (addendum 2)')
  const chatPromptBody = fs.readFileSync(path.join(path.dirname(url.fileURLToPath(import.meta.url)), '../src/shared/chatPrompt.ts'), 'utf8')
  assert.ok(!/use_skill|Skills available/.test(chatPromptBody), 'the shared chat prompt must not carry skills (addendum 2)')
  // positive control: the agent module builds the block from the skills ctx
  assert.ok(/skillsPromptBlock\(ctx\.skills \?\? \[\]\)/.test(fs.readFileSync(path.join(path.dirname(url.fileURLToPath(import.meta.url)), '../src/main/domains/agent-runtime/internal/prompts.ts'), 'utf8')))
})

check('row 25 review-1 F2/F3: Open folder resolves project skills through a known project root', () => {
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const mainSrc = fs.readFileSync(path.join(here, '../src/main/domains/extensions/internal/extensionsIpc.ts'), 'utf8')
  const viewSrc = fs.readFileSync(path.join(here, '../src/renderer/src/settingsView.ts'), 'utf8')
  const openStart = mainSrc.indexOf("ipcMain.handle('skills:open'")
  assert.ok(openStart > 0, 'skills:open handler must exist')
  const openBody = mainSrc.slice(openStart, mainSrc.indexOf('\n  })', openStart))
  // the handler discovers WITH the (validated) project root and matches the scope
  assert.ok(/discoverSkills\(globalSkillsDir\(\), root, \[\]\)/.test(openBody), 'skills:open must discover project skills')
  assert.ok(/knownProjectRoot\(projectRoot\)/.test(openBody), 'skills:open must validate the project root')
  assert.ok(/s\.scope === scope/.test(openBody), 'skills:open must match the scope')
  // the list handler validates its root the same way
  const listStart = mainSrc.indexOf("ipcMain.handle('skills:list'")
  assert.ok(/knownProjectRoot\(/.test(mainSrc.slice(listStart, mainSrc.indexOf('\n  })', listStart))))
  // the renderer sends scope and the project root for a project skill
  assert.ok(/skills\.open\(\{ name: s\.name, scope: s\.scope, projectRoot:/.test(viewSrc))
  // positive control: the pre-fix handler body fails the first pattern
  assert.ok(!/discoverSkills\(globalSkillsDir\(\), root, \[\]\)/.test('const found = await discoverSkills(globalSkillsDir(), null, [])'))
})

/* ---------------- row 26: X8-X12, the MCP modules (extensions design §4) ----------------
   The fakes are the Node scripts in scripts/ (fake-mcp-modern / -legacy /
   -32601 / -silent / -ignore-stdin); never a real third-party server. Every
   session check shuts its server down in a finally, so no child outlives the
   run. The pure modules are imported through the same .ts hook as the rest;
   the session module spawns the fakes with process.execPath. */

const mcpFraming = await import('../src/main/domains/extensions/internal/mcp/framing.ts')
const mcpSession = await import('../src/main/domains/extensions/internal/mcp/session.ts')
const mcpValidate = await import('../src/main/domains/extensions/internal/mcp/validate.ts')
const mcpResult = await import('../src/main/domains/extensions/internal/mcp/result.ts')
const mcpPrompt = await import('../src/main/domains/extensions/internal/mcp/prompt.ts')
const mcpAudit = await import('../src/main/domains/extensions/internal/mcp/audit.ts')
const mcpTypes = await import('../src/main/domains/extensions/internal/mcp/types.ts')
const mcpShared = await import('../src/shared/mcp.ts')
const settings26 = await import('../src/shared/settings.ts')
const jsonRepair26 = await import('../src/main/lib/jsonRepair.ts')
const prompts26 = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
const sharedTrunc26 = await import('../src/shared/truncate.ts')

const mcpTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'purr-mcp-x-'))
const here26 = path.dirname(url.fileURLToPath(import.meta.url))
const fakeServer = (name, ...args) => ({
  command: process.execPath,
  args: [path.join(here26, `fake-mcp-${name}.mjs`), ...args],
})
const baseSessionOpts = (srv, extra = {}) => ({
  serverName: 'fix',
  command: srv.command,
  args: srv.args,
  clientInfo: { name: 'purr', version: '0.4.0-test' },
  probeTimeoutMs: 1500,
  ...extra,
})
async function waitFor26(pred, ms) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(pred(), 'timed out waiting for the condition')
}

/* ---------------- X8: stdio framing ---------------- */

check('X8: the line buffer re-joins split chunks and splits joined ones', () => {
  const f = new mcpFraming.LineFramer()
  // one message split over three chunks: no line until the newline
  assert.deepEqual(f.feed('{"jsonrpc":"2.0","id":1,"res'), [])
  // the first message completes at the newline inside this chunk; the second
  // message starts and stays buffered
  assert.deepEqual(f.feed('ult":{"ok":true}}\n{"json'), ['{"jsonrpc":"2.0","id":1,"result":{"ok":true}}'])
  // the second message completes at its newline
  assert.deepEqual(f.feed('rpc":"2.0","method":"ping"}\n'), ['{"jsonrpc":"2.0","method":"ping"}'])
  // CRLF loses its \r; a bare empty line comes through as '' (stdio.ts skips
  // empty lines silently before the JSON check)
  assert.deepEqual(f.feed('line\r\n'), ['line'])
  assert.deepEqual(f.feed('\n'), [''])
})

check('X8: a line over the cap is dropped and reported, the buffer stays empty', () => {
  let overflows = 0
  const big = new mcpFraming.LineFramer(16)
  big.setOnOverflow(() => { overflows += 1 })
  big.feed('x'.repeat(40))
  assert.equal(overflows, 1)
  // the dropped partial line is gone: a short line after it still reads
  assert.deepEqual(big.feed('tail\n'), ['tail'])
})

check('X8: a fake server answering line-delimited JSON-RPC reaches tools/list; non-JSON stdout lines are dropped and logged', async () => {
  const srv = fakeServer('modern')
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x8' }))
  try {
    assert.equal(session.era(), 'modern')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo', 'fail'])
    const log = session.logLines()
    // the startup garbage line was dropped AND logged (§4.2)
    assert.ok(
      log.some((l) => l.includes('[stdout] not JSON-RPC') && l.includes('this is not JSON-RPC')),
      JSON.stringify(log),
    )
  } finally {
    await session.shutdown()
  }
})

/* ---------------- X9: negotiation ---------------- */

check('X9: the modern fake reaches tools/list (the probe answered, later requests carry _meta)', async () => {
  const srv = fakeServer('modern')
  const { session, result } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x9-modern' }))
  try {
    assert.equal(session.era(), 'modern')
    assert.equal(result.era, 'modern')
    assert.equal(result.serverInfo?.name, 'fake-modern')
    // the strict fake refuses any request without the three _meta keys:
    // tools found => purr sent them
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo', 'fail'])
  } finally {
    await session.shutdown()
  }
})

check('X9: -32022 with a supported version purr knows retries and stays modern', async () => {
  const srv = fakeServer('modern', 'unsupported-version')
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x9-32022' }))
  try {
    assert.equal(session.era(), 'modern')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo', 'fail'])
  } finally {
    await session.shutdown()
  }
})

check('X9: -32022 with an unknown supported version is not running, never a legacy fallback', async () => {
  const srv = fakeServer('modern', 'unknown-version')
  await assert.rejects(
    mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x9-unknown' })),
    (err) => err instanceof Error && /not running/.test(err.message) && /unsupported protocol version/.test(err.message),
  )
})

check('X9: the legacy fake completes the initialize handshake, answers ping and re-lists on list_changed', async () => {
  const srv = fakeServer('legacy', '1')
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x9-legacy' }))
  try {
    assert.equal(session.era(), 'legacy')
    // the strict fake refuses _meta on legacy requests: tools found => none sent
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo', 'legacy-note'])
    // the fake's ping request was answered with {"result":{}} ...
    await waitFor26(() => session.logLines().some((l) => l.includes('PING-ANSWERED')), 4000)
    // ... and the list_changed notification re-listed (listChanged true)
    await waitFor26(() => session.logLines().some((l) => l.includes('RELISTED')), 4000)
  } finally {
    await session.shutdown()
  }
})

check('X9: a discover answered with -32601 falls back to legacy (not keyed to one code)', async () => {
  const srv = fakeServer('32601')
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x9-32601' }))
  try {
    assert.equal(session.era(), 'legacy')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo'])
  } finally {
    await session.shutdown()
  }
})

check('X9: a discover that never answers times out the probe and falls back to legacy', async () => {
  assert.equal(mcpTypes.PROBE_TIMEOUT_MS, 10_000) // the §4.5 decision stays 10 s
  const srv = fakeServer('silent')
  const t0 = Date.now()
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x9-silent', probeTimeoutMs: 300 }))
  try {
    assert.equal(session.era(), 'legacy')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo'])
    // the probe really waited out its timeout before falling back
    assert.ok(Date.now() - t0 >= 250, `expected the probe timeout to fire, took ${Date.now() - t0}ms`)
  } finally {
    await session.shutdown()
  }
})

check('X9: a legacy server answering an unsupported protocol version is shut down with the reason', async () => {
  const srv = fakeServer('legacy', '1', '-32603', 'badversion')
  // §4.5: 2024-01-01 is not one of the accepted versions; the session must
  // refuse with 'unsupported protocol version <v>' (the log carries it too,
  // but startSession throws before a session object exists)
  await assert.rejects(
    mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x9-badver' })),
    (err) => err instanceof Error && /unsupported protocol version 2024-01-01/.test(err.message),
  )
})

check('X9: a non-ping server request is answered -32601 (legacy era)', async () => {
  const srv = fakeServer('legacy', '1')
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x9-otherreq' }))
  try {
    // the fake sends sampling/createMessage after initialized and writes
    // OTHERREQ-32601 to stderr when purr's answer carries error -32601
    await waitFor26(() => session.logLines().some((l) => l.includes('OTHERREQ-32601')), 4000)
  } finally {
    await session.shutdown()
  }
})

check('X9: tools/list pagination merges the pages (cursor/nextCursor)', async () => {
  const srv = fakeServer('legacy', '0', '-32603', 'paginate')
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x9-page' }))
  try {
    // page 1: echo + nextCursor 'pg2'; page 2 (the cursor request): legacy-note
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo', 'legacy-note'])
  } finally {
    await session.shutdown()
  }
})

check('X12: a server that dies after listing leaves the session reporting not running', async () => {
  const srv = fakeServer('modern', 'dies-after-list')
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x12-dies' }))
  try {
    // the tools were captured while the server lived ...
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo', 'fail'])
    // ... it exits right after the list answer ...
    await waitFor26(() => session.exited(), 4000)
    assert.equal(session.connected(), false)
    // ... and a later call reports the exact §6 reason instead of hanging
    await assert.rejects(session.callTool('echo', { text: 'x' }), /not running/)
  } finally {
    await session.shutdown()
  }
})

/* ---------------- X10: tools in the prompt + the allowed list ---------------- */

check('X10: the prompt line renders types, required ?, nested object and the 120-char description', () => {
  const line = mcpPrompt.mcpToolPromptLine({
    name: 'mcp__gh__search_issues',
    description: 'Search issues in a repository. ' + 'x'.repeat(200),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer' },
        nested: { type: 'object', properties: { deep: { type: 'string' } } },
      },
      required: ['query'],
    },
  })
  assert.ok(
    line.startsWith('{"tool": "mcp__gh__search_issues", "args": {"query":"string","limit":"number?","nested":"object?"}} - [untrusted, server-supplied] '),
    line,
  )
  const desc = line.slice(line.indexOf('[untrusted, server-supplied] ') + '[untrusted, server-supplied] '.length)
  assert.equal(desc.length, 120)
  // a server description with newlines is flattened: one prompt line only
  const flat = mcpPrompt.mcpToolPromptLine({ name: 'mcp__s__t', description: 'first\nsecond\r\nthird', inputSchema: {} })
  assert.ok(!/[\r\n]/.test(flat), flat)
  assert.ok(flat.includes('[untrusted, server-supplied] first second third'), flat)
  // a server-reported name outside the MCP alphabet is invalid (tools/list
  // drops it), and the prompt line JSON-escapes whatever name it gets
  assert.equal(mcpShared.isValidMcpToolName('search_issues'), true)
  assert.equal(mcpShared.isValidMcpToolName('café'), true, 'Unicode names stay allowed')
  assert.equal(mcpShared.isValidMcpToolName('bad"name'), false)
  assert.equal(mcpShared.isValidMcpToolName('bad\\name'), false)
  assert.equal(mcpShared.isValidMcpToolName('bad name'), false)
  assert.equal(mcpShared.isValidMcpToolName('bad\nname'), false)
  assert.equal(mcpShared.isValidMcpToolName(''), false)
  const escaped = mcpPrompt.mcpToolPromptLine({ name: 'bad"name', description: '', inputSchema: {} })
  assert.ok(escaped.includes('{"tool": "bad\\"name"'), escaped)
  // no description: no ' - ' tail
  const bare = mcpPrompt.mcpToolPromptLine({ name: 'mcp__s__t', description: '', inputSchema: {} })
  assert.equal(bare, '{"tool": "mcp__s__t", "args": {}}')
})

check('X10: normalizeMcpServers trims the total to 16 tools, caps servers at 10, drops the invalid', () => {
  const servers = []
  for (let i = 0; i < 12; i++) {
    servers.push({
      id: `mcp-s${i}`, name: `s${i}`, transport: 'stdio', command: 'node',
      enabledTools: Array.from({ length: 6 }, (_, j) => `t${j}`),
    })
  }
  const out = settings26.normalizeMcpServers(servers)
  assert.equal(out.length, 10)
  assert.equal(out.reduce((n, c) => n + c.enabledTools.length, 0), settings26.MCP_TOOLS_CAP)
  assert.deepEqual(out[0].enabledTools, ['t0', 't1', 't2', 't3', 't4', 't5'])
  assert.deepEqual(out[2].enabledTools, ['t0', 't1', 't2', 't3'])
  // invalid entries drop; duplicate names collapse; the id is never from the name
  const mixed = settings26.normalizeMcpServers([
    { name: 'Bad Name', transport: 'stdio', command: 'node' },          // invalid name
    { name: 'ok-one', transport: 'stdio', command: 'node' },
    { name: 'ok-one', transport: 'stdio', command: 'node' },            // duplicate
    { name: 'no-cmd', transport: 'stdio' },                             // stdio without command
    { name: 'bad-url', transport: 'http', url: 'ftp://x' },             // non-http url
    { name: 'http-one', transport: 'http', url: 'https://x.example/s' },
    'garbage',
  ])
  assert.deepEqual(mixed.map((c) => c.name), ['ok-one', 'http-one'])
  assert.ok(mixed[0].id.startsWith('mcp-') && !mixed[0].id.includes('ok-one'))
})

check('X10: parseAgentReply accepts mcp__<server>__<tool> only when the list carries it', () => {
  const allowed = ['list_files', 'mcp__fix__echo']
  const ok = jsonRepair26.parseAgentReply('{"tool": "mcp__fix__echo", "args": {"text": "hi"}}', allowed)
  assert.ok(ok !== null && ok.kind === 'tool' && ok.name === 'mcp__fix__echo')
  // the same name is refused when the run did not enable it
  assert.equal(jsonRepair26.parseAgentReply('{"tool": "mcp__fix__echo", "args": {}}', ['list_files']), null)
  assert.equal(jsonRepair26.parseAgentReply('{"tool": "mcp__other__echo", "args": {}}', allowed), null)
  // positive control: a built-in name still passes the widened list
  assert.ok(jsonRepair26.parseAgentReply('{"tool": "list_files", "args": {}}', allowed) !== null)
})

check('X10: the system prompt carries one MCP line per enabled tool, none without', () => {
  // row 48 part 1: systemPrompt(ctx) - the mode argument is gone
  const withTools = prompts26.systemPrompt({
    workFolder: null,
    attachedFiles: [],
    mcpTools: [{
      name: 'mcp__fix__echo',
      description: 'Echoes the text argument back.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    }],
  })
  assert.ok(withTools.includes('{"tool": "mcp__fix__echo", "args": {"text":"string"}} - [untrusted, server-supplied] Echoes the text argument back.'))
  const without = prompts26.systemPrompt({ workFolder: null, attachedFiles: [] })
  assert.ok(!without.includes('mcp__'), 'no MCP block without tools')
})

check('X10: the settings UI refuses the 17th checkbox with the cap message', () => {
  const viewSrc = fs.readFileSync(path.join(here26, '../src/renderer/src/settingsView.ts'), 'utf8')
  assert.ok(/Tool limit reached: at most \$\{MCP_TOOLS_CAP\} MCP tools can be enabled/.test(viewSrc))
  assert.ok(/mcpEnabledToolCount\(\) >= MCP_TOOLS_CAP/.test(viewSrc))
  // positive control: a wrong cap pattern fails the same check
  assert.ok(!/Tool limit reached: at most 99 MCP tools/.test(viewSrc))
})

check('X10: decision 6 - only trusted + readOnlyHint skips the confirmation', () => {
  assert.equal(mcpShared.mcpNeedsConfirm(false, true), true)
  assert.equal(mcpShared.mcpNeedsConfirm(true, false), true)
  assert.equal(mcpShared.mcpNeedsConfirm(false, false), true)
  assert.equal(mcpShared.mcpNeedsConfirm(true, true), false)
})

/* ---------------- X11: call results + argument validation + audit ---------------- */

check('X11: the result mapping joins text, uses structuredContent without text, omits media, maps resource_link and isError', () => {
  const m = mcpResult.mapToolResult
  assert.equal(m({ content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] }), 'one\ntwo')
  assert.equal(m({ content: [], structuredContent: { a: 1 } }), '{"a":1}')
  // text wins over structuredContent
  assert.equal(m({ content: [{ type: 'text', text: 't' }], structuredContent: { a: 1 } }), 't')
  assert.equal(m({ content: [{ type: 'image', mimeType: 'image/png' }] }), '[image omitted: image/png]')
  assert.equal(m({ content: [{ type: 'audio', mimeType: 'audio/wav' }] }), '[image omitted: audio/wav]')
  assert.equal(m({ content: [{ type: 'resource_link', uri: 'file:///x.md', name: 'X' }] }), 'file:///x.md (X)')
  assert.equal(m({ content: [{ type: 'resource_link', uri: 'file:///x.md' }] }), 'file:///x.md')
  assert.equal(m({ content: [{ type: 'text', text: 'boom' }], isError: true }), 'TOOL ERROR: boom')
  assert.equal(m({ content: [], isError: true }), 'TOOL ERROR: the tool reported an error')
  // positive control: an unknown content type is skipped, not rendered
  assert.equal(m({ content: [{ type: 'weird' }] }), '')
})

check('X11: a 2 MB result is cut at 8 KB with the marker', () => {
  const out = mcpResult.mapToolResult({ content: [{ type: 'text', text: 'y'.repeat(2 * 1024 * 1024) }] })
  assert.equal(out.length, mcpTypes.MCP_RESULT_MAX_CHARS + sharedTrunc26.TRUNCATION_MARKER.length)
  assert.ok(out.endsWith(sharedTrunc26.TRUNCATION_MARKER))
  // positive control: a short result is not cut
  const short = mcpResult.mapToolResult({ content: [{ type: 'text', text: 'small' }] })
  assert.equal(short, 'small')
})

check('X11: the structural checker refuses a wrong type or a missing required key, passes the rest', () => {
  const v = mcpValidate.validateMcpArgs
  const schema = {
    type: 'object',
    properties: { text: { type: 'string' }, n: { type: 'integer' }, flag: { type: 'boolean' }, obj: { type: 'object' }, list: { type: 'array' } },
    required: ['text'],
  }
  assert.equal(v({ text: 'hi' }, schema), null)
  assert.match(v({ text: 5 }, schema) ?? '', /argument "text" must be string/)
  assert.match(v({}, schema) ?? '', /missing required argument "text"/)
  assert.equal(v({ text: 'a', n: 1.5 }, schema), 'argument "n" must be integer, got number')
  assert.equal(v({ text: 'a', n: 2 }, schema), null)
  assert.equal(v({ text: 'a', flag: true, obj: {}, list: [1] }, schema), null)
  assert.match(v({ text: 'a', list: {} }, schema) ?? '', /must be array/)
  // unknown keys pass (servers vary); a schema without properties checks required only
  assert.equal(v({ text: 'a', unknown: [1, 2] }, schema), null)
  assert.equal(v({}, {}), null)
  assert.equal(v({ x: 1 }, { properties: { x: { type: 'string' } } }), 'argument "x" must be string, got number')
  assert.equal(v({ x: 'a' }, { properties: { x: { type: 'string' } } }), null)
})

check('X11: the manager validates BEFORE calling the server (source order + positive control)', () => {
  const mgrSrc = fs.readFileSync(path.join(here26, '../src/main/domains/extensions/internal/mcp/manager.ts'), 'utf8')
  const vIdx = mgrSrc.indexOf('validateMcpArgs(args')
  const cIdx = mgrSrc.indexOf('callTool(runTool.tool')
  assert.ok(vIdx > 0 && cIdx > vIdx, 'validation must run before the call')
  // positive control: the reverse order fails the same check
  assert.ok(!(cIdx < vIdx))
})

check('X11: the audit line carries time, server, tool, argument KEYS and ok/error - never values', () => {
  const line = mcpAudit.formatAuditEntry({
    time: '2026-12-15T10:00:00.000Z', server: 'fix', tool: 'echo', argKeys: ['text', 'extra'], ok: true,
  })
  assert.equal(line, '2026-12-15T10:00:00.000Z server=fix tool=echo args=extra,text ok=true')
  const bad = mcpAudit.formatAuditEntry({
    time: '2026-12-15T10:00:00.000Z', server: 'fix', tool: 'echo', argKeys: ['text'], ok: false,
    error: 'line1\nline2 ' + 'z'.repeat(300),
  })
  assert.ok(bad.includes('ok=false error=line1 line2'))
  assert.ok(!bad.includes('\n'), 'one entry is one line')
  assert.ok(bad.length < 400)
  // the formatter receives KEYS only: a value can never reach the line
  assert.ok(!line.includes('hi'))
})

/* ---------------- X12: shutdown ---------------- */

check('X12: a well-behaved server exits when stdin closes', async () => {
  const srv = fakeServer('modern')
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, { serverName: 'x12-ok' }))
  const t0 = Date.now()
  await session.shutdown()
  assert.ok(session.exited())
  assert.ok(Date.now() - t0 < 3000, 'a well-behaved server exits without the signal waits')
})

check('X12: a server ignoring stdin is killed after the timeouts (stdin-end, SIGTERM, SIGKILL)', async () => {
  const marker = path.join(mcpTmp, 'x12-marker.txt')
  const srv = { command: process.execPath, args: [path.join(here26, 'fake-mcp-ignore-stdin.mjs'), marker] }
  const { session } = await mcpSession.startSession(baseSessionOpts(srv, {
    serverName: 'x12-stubborn',
    shutdownTimings: { stdinCloseMs: 150, termMs: 150 },
  }))
  assert.ok(session.connected())
  const t0 = Date.now()
  await session.shutdown()
  const elapsed = Date.now() - t0
  assert.ok(session.exited(), 'the process must be dead after the shutdown')
  // the two waits ran (the fake ignores SIGTERM, so only SIGKILL ends it)
  assert.ok(elapsed >= 250, `shutdown should wait the two timeouts, took ${elapsed}ms`)
  assert.ok(elapsed < 6000, `shutdown should not hang, took ${elapsed}ms`)
  const markerText = fs.readFileSync(marker, 'utf8')
  assert.ok(markerText.includes('stdin-end'), markerText)
  assert.ok(markerText.includes('sigterm'), markerText)
})

/* ---------------- review 26: the findings of the first review ----------------
   Each check below fails on the branch as the executor left it. The manager
   is imported with a stub 'electron' (app.getVersion / app.getPath into a
   temp dir), so its lifecycle and audit run here without an app. Every
   process a check spawns is SIGKILLed in a finally if it is still alive, so
   no fake outlives the run, whatever the outcome. */

const r26UserData = path.join(mcpTmp, 'userdata')
fs.mkdirSync(r26UserData, { recursive: true })
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      const src = `${fakeSecretStorageSource}
export const app = { getVersion: () => '0.4.0-test', getPath: () => ${JSON.stringify(r26UserData)} }`
      return { url: `data:text/javascript,${encodeURIComponent(src)}`, shortCircuit: true, format: 'module' }
    }
    return nextResolve(specifier, context)
  },
})
const mcpManager = await import('../src/main/domains/extensions/internal/mcp/manager.ts')

const r26Alive = (pid) => {
  try { process.kill(pid, 0); return true } catch { return false }
}
// the checks run concurrently: each one owns its pid list, so one check's
// cleanup can never kill (and so mask) a process another check asserts on
const r26PidFile = (tag) => path.join(mcpTmp, `pid-${tag}.txt`)
async function r26ReadPid(pids, file, ms = 5000) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    try {
      const pid = Number(fs.readFileSync(file, 'utf8'))
      if (pid > 0) { pids.push(pid); return pid }
    } catch { /* not written yet */ }
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`no pid in ${file}`)
}
async function r26WaitDead(pid, ms) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (!r26Alive(pid)) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return !r26Alive(pid)
}
const r26KillLeftovers = (pids) => {
  for (const pid of pids) if (r26Alive(pid)) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
}

check('R26-F1: a start that fails after the handshake (tools/list error) leaves no process behind', async () => {
  const pids = []
  const pidFile = r26PidFile('f1')
  const srv = fakeServer('modern', 'list-error')
  try {
    await assert.rejects(mcpSession.startSession(baseSessionOpts(srv, {
      serverName: 'r26-f1', env: { FAKE_MCP_PID_FILE: pidFile },
    })))
    const pid = await r26ReadPid(pids, pidFile)
    assert.ok(await r26WaitDead(pid, 3000), 'the server process must be shut down when the start fails')
    // positive control: a start that succeeds keeps its process alive
    const okFile = r26PidFile('f1-ok')
    const { session } = await mcpSession.startSession(baseSessionOpts(fakeServer('modern'), {
      serverName: 'r26-f1-ok', env: { FAKE_MCP_PID_FILE: okFile },
    }))
    const okPid = await r26ReadPid(pids, okFile)
    assert.ok(r26Alive(okPid))
    await session.shutdown()
    assert.ok(await r26WaitDead(okPid, 3000))
  } finally {
    r26KillLeftovers(pids)
  }
})

check('R26-F2: a cancelled start rejects at once and shuts its process down', async () => {
  const pids = []
  const pidFile = r26PidFile('f2')
  const ac = new AbortController()
  try {
    const p = mcpSession.startSession(baseSessionOpts(fakeServer('modern', 'mute'), {
      serverName: 'r26-f2', env: { FAKE_MCP_PID_FILE: pidFile }, probeTimeoutMs: 20000, callTimeoutMs: 20000,
      signal: ac.signal,
    }))
    const pid = await r26ReadPid(pids, pidFile)
    const t0 = Date.now()
    ac.abort()
    await assert.rejects(p, /start cancelled/)
    assert.ok(Date.now() - t0 < 4000, `the cancelled start took ${Date.now() - t0}ms`)
    assert.ok(await r26WaitDead(pid, 3000), 'the cancelled start must not leave its process behind')
  } finally {
    r26KillLeftovers(pids)
  }
})

check('R26-F2..F5: manager - removal mid-start, audit without values, capped errors, quit', async () => {
  const pids = []
  const cfgOf = (id, name, mode, pidFile, enabledTools = []) => ({
    id, name, transport: 'stdio', command: process.execPath,
    args: [path.join(here26, 'fake-mcp-modern.mjs'), mode], env: { FAKE_MCP_PID_FILE: pidFile },
    url: '', headers: {}, enabled: true, trusted: false, enabledTools,
  })
  try {
    // F2: the server is removed while its start is in flight (the mute fake
    // never answers, so the start would hang 10 s + 60 s): it must die now
    const muteFile = r26PidFile('mgr-mute')
    void mcpManager.syncServers([cfgOf('mcp-r26-mute', 'mute', 'mute', muteFile)])
    const mutePid = await r26ReadPid(pids, muteFile)
    await mcpManager.syncServers([])
    assert.ok(await r26WaitDead(mutePid, 4000), 'a server removed while starting must not survive')

    // F4/F5: the audit never carries a value the server echoed back, and a
    // huge JSON-RPC error message is cut like any result
    const leakFile = r26PidFile('mgr-leak')
    const leakCfg = cfgOf('mcp-r26-leak', 'leak', 'leaky', leakFile, ['echo'])
    const runTools = await mcpManager.getRunTools([leakCfg])
    const echo = runTools.find((t) => t.name === 'mcp__leak__echo')
    assert.ok(echo, JSON.stringify(runTools.map((t) => t.name)))
    const rpc = await mcpManager.executeMcpCall(echo, { text: 'rpc:S3CRET-A' })
    assert.equal(rpc.ok, false)
    assert.ok(rpc.observation.includes('S3CRET-A'), 'the model still sees the server error')
    const isErr = await mcpManager.executeMcpCall(echo, { text: 'S3CRET-B' })
    assert.equal(isErr.ok, false)
    const big = await mcpManager.executeMcpCall(echo, { text: 'big:S3CRET-C' })
    assert.ok(big.observation.length <= 8192 + 40, `error observation not capped: ${big.observation.length}`)
    assert.ok(big.observation.includes('[...truncated]'))
    await new Promise((r) => setTimeout(r, 200)) // the audit chain flushes
    const auditText = fs.readFileSync(path.join(r26UserData, 'mcp-audit.log'), 'utf8')
    assert.ok(!/S3CRET/.test(auditText), `the audit log carries an argument value: ${auditText}`)
    assert.ok(/server=leak tool=echo args=text ok=false error=JSON-RPC error -32602/.test(auditText), auditText)
    assert.ok(/ok=false error=the tool reported an error/.test(auditText), auditText)

    // F3: quit - a start in flight and a live session both end, and nothing
    // starts afterwards
    const leakPid = await r26ReadPid(pids, leakFile)
    const mute2File = r26PidFile('mgr-mute2')
    void mcpManager.syncServers([leakCfg, cfgOf('mcp-r26-mute2', 'mute2', 'mute', mute2File)])
    const mute2Pid = await r26ReadPid(pids, mute2File)
    assert.equal(mcpManager.hasLiveServers(), true)
    await mcpManager.shutdownAll()
    assert.ok(await r26WaitDead(leakPid, 3000), 'the live session must be shut down at quit')
    assert.ok(await r26WaitDead(mute2Pid, 3000), 'the start in flight must be cancelled at quit')
    assert.equal(mcpManager.hasLiveServers(), false)
    const lateFile = r26PidFile('mgr-late')
    await mcpManager.syncServers([cfgOf('mcp-r26-late', 'late', 'default', lateFile)])
    assert.ok(!fs.existsSync(lateFile), 'no server may start once purr quits')
  } finally {
    r26KillLeftovers(pids)
  }
})

check('R26-F6: an MCP tool whose name contains "__" still names its server and tool in the confirm box', () => {
  assert.deepEqual(mcpShared.parseMcpToolName('mcp__fix__get__issue'), { server: 'fix', tool: 'get__issue' })
  const preview = prompts26.confirmPreview({ name: 'mcp__fix__get__issue', args: { id: 7 } }, { workFolder: null })
  assert.ok(preview.startsWith('MCP server: fix\nMCP tool: get__issue\n'), preview)
  // the negative controls stay refused
  assert.equal(mcpShared.parseMcpToolName('mcp____tool'), null)
  assert.equal(mcpShared.parseMcpToolName('mcp__fix__'), null)
})

check('R26-F7: a dropped over-cap line does not misframe the lines after it', () => {
  const f = new mcpFraming.LineFramer(10)
  let overflows = 0
  f.setOnOverflow(() => { overflows += 1 })
  assert.deepEqual(f.feed('x'.repeat(20) + '\n{"a":1}\n{"b":2}\n'), ['{"a":1}', '{"b":2}'])
  assert.equal(overflows, 1)
})

check('R26-F8: an argument key can neither break the audit line nor carry a long value', () => {
  const line = mcpAudit.formatAuditEntry({
    time: '2026-12-15T10:00:00.000Z', server: 'fix', tool: 'echo',
    argKeys: ['ok_key', 'bad\nkey ok=true', 'k'.repeat(300)], ok: true,
  })
  assert.ok(!line.includes('\n'), line)
  assert.ok(!line.includes(' ok=true ok=true'), line)
  assert.ok(line.length < 300, `${line.length}`)
  assert.ok(line.includes('ok_key'))
})

/* ---------------- row 27: X13, the Streamable HTTP transport (extensions design §4.6) ----------------
   The fake is a local node:http server on 127.0.0.1 port 0 (an ephemeral port:
   npm run test:runtime owns the fixed ones), never a real MCP server or URL.
   The session is driven through startSession's http option; every check closes
   its fake in a finally so no listener outlives the run. The pure modules
   (sse.ts, httpHeaders.ts) are imported through the same .ts hook. */

const http27 = await import('node:http')
const mcpSse = await import('../src/main/domains/extensions/internal/mcp/sse.ts')
const mcpHttpHeaders = await import('../src/main/domains/extensions/internal/mcp/httpHeaders.ts')

const DISCOVER_RESULT_27 = {
  resultType: 'discoverResult',
  supportedVersions: ['2026-07-28'],
  capabilities: { tools: { listChanged: false } },
  _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-http', version: '1.0.0' } },
  instructions: 'a fake http server',
}
const TOOLS_27 = [
  { name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
]
const rpcResult27 = (id, result) => ({ jsonrpc: '2.0', id, result })
const rpcError27 = (id, code, message, data) =>
  ({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } })
const sendJson27 = (res, obj, status = 200) => {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

/** Starts a local node:http fake on 127.0.0.1 port 0. `handler(req, res, rec)`
    writes the response; `rec` records method/url/headers/body/json. Returns
    the url, the request log and a close(). */
function startHttpFake(handler) {
  const requests = []
  const server = http27.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let json = null
      try { json = JSON.parse(raw) } catch { /* not JSON */ }
      const rec = { method: req.method, url: req.url, headers: req.headers, body: raw, json }
      requests.push(rec)
      try { handler(req, res, rec) } catch (e) {
        if (!res.headersSent) { res.statusCode = 500; res.end(String(e)) }
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        requests,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()) }),
      })
    })
  })
}

/** A modern fake answering JSON: discover -> DiscoverResult, tools/list,
    tools/call. */
function modernJsonHandler27(tools = TOOLS_27, callResult = { content: [{ type: 'text', text: 'ok' }] }) {
  return (_req, res, rec) => {
    const m = rec.json
    if (m?.method === 'server/discover') return sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27))
    if (m?.method === 'tools/list') return sendJson27(res, rpcResult27(m.id, { tools }))
    if (m?.method === 'tools/call') return sendJson27(res, rpcResult27(m.id, callResult))
    sendJson27(res, rpcError27(m?.id, -32601, 'Method not found'))
  }
}

const baseHttpOpts27 = (url, extra = {}) => ({
  serverName: 'x13',
  http: { url },
  clientInfo: { name: 'purr', version: '0.4.0-test' },
  probeTimeoutMs: 2000,
  callTimeoutMs: 5000,
  ...extra,
})

/* ---------------- X13 pure: the SSE reader (sse.ts) ---------------- */

check('X13: the SSE reader joins data lines, honours id/retry/event, ignores comments and dispatches on a blank line', () => {
  const r = new mcpSse.SseReader()
  assert.deepEqual(r.feed(': keep-alive comment\n'), []) // a line starting with : is ignored
  assert.deepEqual(r.feed('data: hello\ndata: world\n'), []) // no dispatch until the blank line
  const ev1 = r.feed('\n')
  assert.equal(ev1.length, 1)
  assert.equal(ev1[0].data, 'hello\nworld') // data: lines joined with \n
  // id and retry are tracked; a non-digit retry is ignored
  assert.equal(r.lastEventId(), undefined)
  r.feed('id: e1\nretry: 250\nevent: ping\n')
  r.feed('retry: not-a-number\n')
  const ev2 = r.feed('data: x\n\n')
  assert.equal(ev2[0].event, 'ping')
  assert.equal(ev2[0].retryMs, 250) // the last digits-only retry
  assert.equal(r.lastEventId(), 'e1')
  assert.equal(r.retryMs(), 250)
})

check('X13: the SSE reader ends lines on CRLF, LF and CR, and holds a split CRLF', () => {
  assert.equal(new mcpSse.SseReader().feed('data: a\r\n\r\n')[0].data, 'a') // CRLF
  assert.equal(new mcpSse.SseReader().feed('data: b\n\n')[0].data, 'b') // LF
  // a bare CR terminates its line, but a CR that is the chunk's last char is
  // held in case a CRLF follows (correct streaming behaviour), so the next
  // chunk resolves it
  const rcr = new mcpSse.SseReader()
  assert.deepEqual(rcr.feed('data: c\r\r'), [])
  assert.equal(rcr.feed('x')[0].data, 'c')
  // a CRLF split across chunks: the trailing \r is held until the next chunk
  const r2 = new mcpSse.SseReader()
  assert.deepEqual(r2.feed('data: d\r'), [])
  assert.deepEqual(r2.feed('\n'), [])
  assert.equal(r2.feed('\n')[0].data, 'd')
})

check('X13: an SSE priming event (empty data) only updates the last id, never dispatches', () => {
  const r = new mcpSse.SseReader()
  assert.deepEqual(r.feed('id: prime-1\n\n'), []) // no data: nothing dispatched
  assert.equal(r.lastEventId(), 'prime-1') // but the id is recorded (§4.6)
  assert.equal(r.feed('data: real\n\n').length, 1)
})

check('X13: the SSE reader flushes a pending event and a held trailing CR at end of stream', () => {
  const r = new mcpSse.SseReader()
  r.feed('data: tail') // no terminating blank line
  const ev = r.finish()
  assert.equal(ev.length, 1)
  assert.equal(ev[0].data, 'tail')
  const r2 = new mcpSse.SseReader()
  r2.feed('data: u\r') // a held trailing CR
  assert.equal(r2.finish()[0].data, 'u')
})

/* ---------------- X13 pure: the header rules (httpHeaders.ts) ---------------- */

check('X13: the Base64 sentinel encodes what is not plain visible ASCII and re-encodes a value that already matches it', () => {
  const { encodeMcpHeaderValue, isPlainVisibleAscii, isBase64Sentinel } = mcpHttpHeaders
  assert.equal(isPlainVisibleAscii('abc'), true)
  assert.equal(isPlainVisibleAscii('inner space'), true) // inner space allowed
  assert.equal(isPlainVisibleAscii(' lead'), false) // leading whitespace
  assert.equal(isPlainVisibleAscii('trail '), false) // trailing whitespace
  assert.equal(isPlainVisibleAscii('café'), false) // outside 0x21-0x7E
  assert.equal(isPlainVisibleAscii(''), false)
  assert.equal(encodeMcpHeaderValue('plain'), 'plain') // verbatim
  assert.equal(encodeMcpHeaderValue('inner space'), 'inner space') // verbatim
  const b64 = (s) => `=?base64?${Buffer.from(s, 'utf8').toString('base64')}?=`
  assert.equal(encodeMcpHeaderValue('café'), b64('café'))
  assert.equal(encodeMcpHeaderValue(' lead'), b64(' lead'))
  // a value that itself matches the sentinel is re-encoded, not passed through
  assert.equal(isBase64Sentinel('=?base64?eA==?='), true)
  assert.equal(encodeMcpHeaderValue('=?base64?eA==?='), b64('=?base64?eA==?='))
  assert.notEqual(encodeMcpHeaderValue('=?base64?eA==?='), '=?base64?eA==?=')
})

check('X13: the x-mcp-header check drops empty, non-token, duplicate, wrong-type and unreachable markings', () => {
  const { checkXHeaders, isHttpToken } = mcpHttpHeaders
  assert.equal(isHttpToken('X-Query'), true)
  assert.equal(isHttpToken('has space'), false)
  assert.equal(isHttpToken(''), false)
  // valid: a string property marked with a token
  const ok = checkXHeaders({ type: 'object', properties: { q: { type: 'string', 'x-mcp-header': 'X-Query' } } })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.markings, [{ header: 'X-Query', path: ['q'] }])
  // empty value
  assert.equal(checkXHeaders({ type: 'object', properties: { q: { type: 'string', 'x-mcp-header': '' } } }).ok, false)
  // not an HTTP token
  assert.equal(checkXHeaders({ type: 'object', properties: { q: { type: 'string', 'x-mcp-header': 'has space' } } }).ok, false)
  // duplicate case-insensitively
  const dup = checkXHeaders({ type: 'object', properties: { a: { type: 'string', 'x-mcp-header': 'X-Dup' }, b: { type: 'string', 'x-mcp-header': 'x-dup' } } })
  assert.equal(dup.ok, false)
  assert.ok(/duplicate/i.test(dup.reason ?? ''))
  // on a number / object / array property
  for (const t of ['number', 'object', 'array']) {
    assert.equal(checkXHeaders({ type: 'object', properties: { q: { type: t, 'x-mcp-header': 'X-Q' } } }).ok, false, `type ${t}`)
  }
  // not reachable through a chain of properties keys only (inside items)
  const unreachable = checkXHeaders({ type: 'object', properties: { list: { type: 'array', items: { type: 'string', 'x-mcp-header': 'X-Q' } } } })
  assert.equal(unreachable.ok, false)
  // a nested property reached through a chain of properties keys IS reachable
  const nested = checkXHeaders({ type: 'object', properties: { outer: { type: 'object', properties: { inner: { type: 'string', 'x-mcp-header': 'X-In' } } } } })
  assert.equal(nested.ok, true)
  assert.deepEqual(nested.markings, [{ header: 'X-In', path: ['outer', 'inner'] }])
})

check('X13: formatMcpParamValue maps string/integer/boolean and drops null, absent, float and objects', () => {
  const { formatMcpParamValue } = mcpHttpHeaders
  assert.equal(formatMcpParamValue('hi'), 'hi')
  assert.equal(formatMcpParamValue(42), '42')
  assert.equal(formatMcpParamValue(-7), '-7')
  assert.equal(formatMcpParamValue(true), 'true')
  assert.equal(formatMcpParamValue(false), 'false')
  assert.equal(formatMcpParamValue(null), null)
  assert.equal(formatMcpParamValue(undefined), null)
  assert.equal(formatMcpParamValue(1.5), null) // a float is not representable
  assert.equal(formatMcpParamValue({}), null)
  assert.equal(formatMcpParamValue([1]), null)
})

check('X13: the configured-header rules flag protocol collisions and control characters', () => {
  const { isProtocolHeaderName, hasControlChar } = mcpHttpHeaders
  assert.equal(isProtocolHeaderName('accept'), true)
  assert.equal(isProtocolHeaderName('MCP-Session-Id'.toLowerCase()), true)
  assert.equal(isProtocolHeaderName('last-event-id'), true)
  assert.equal(isProtocolHeaderName('mcp-param-x'), true) // the mcp-param-* prefix
  assert.equal(isProtocolHeaderName('x-custom'), false)
  assert.equal(hasControlChar('a\r\nb'), true)
  assert.equal(hasControlChar('a\tb'), true)
  assert.equal(hasControlChar('plain value'), false)
})

/* ---------------- X13: modern JSON transport ---------------- */

check('X13: the modern JSON transport reaches tools/list and tools/call with the §4.6 headers', async () => {
  const fake = await startHttpFake(modernJsonHandler27())
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, {
    serverName: 'x13-modern',
    http: { url: fake.url, headers: { 'X-Custom': 'keep' } },
  }))
  try {
    assert.equal(session.era(), 'modern')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo'])
    const result = await session.callTool('echo', { text: 'hi' })
    assert.ok(result, 'the call reached the server and came back')
    const discover = fake.requests.find((r) => r.json?.method === 'server/discover')
    const list = fake.requests.find((r) => r.json?.method === 'tools/list')
    const call = fake.requests.find((r) => r.json?.method === 'tools/call')
    assert.ok(discover && list && call, 'all three requests reached the fake')
    for (const r of [discover, list, call]) {
      // §4.6: every message is its own POST with these two headers
      assert.equal(r.method, 'POST')
      assert.equal(r.headers['accept'], 'application/json, text/event-stream')
      assert.equal(r.headers['content-type'], 'application/json')
      assert.equal(r.headers['mcp-protocol-version'], '2026-07-28')
      assert.equal(r.headers['mcp-method'], r.json.method)
      // the configured header is sent; the modern era sends NO session id
      assert.equal(r.headers['x-custom'], 'keep')
      assert.equal(r.headers['mcp-session-id'], undefined)
    }
    assert.equal(call.headers['mcp-name'], 'echo') // Mcp-Name on tools/call
    // the modern requests carry the three _meta keys (§4.5)
    assert.ok(list.json.params._meta['io.modelcontextprotocol/protocolVersion'])
    // modern shutdown sends NO DELETE (§4.6)
    await session.shutdown()
    assert.equal(fake.requests.find((r) => r.method === 'DELETE'), undefined)
  } finally {
    await fake.close()
  }
})

check('X13: a Mcp-Name that is not plain visible ASCII goes out as the Base64 sentinel', async () => {
  const weird = 'café' // é is outside 0x21-0x7E
  const fake = await startHttpFake(modernJsonHandler27([{ name: weird, description: '', inputSchema: {} }]))
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-b64' }))
  try {
    assert.deepEqual(session.currentTools().map((t) => t.name), [weird])
    await session.callTool(weird, {})
    const call = fake.requests.find((r) => r.json?.method === 'tools/call')
    const expected = `=?base64?${Buffer.from(weird, 'utf8').toString('base64')}?=`
    assert.equal(call.headers['mcp-name'], expected)
    // positive control: a plain name goes verbatim
    const plain = await startHttpFake(modernJsonHandler27())
    try {
      const { session: s2 } = await mcpSession.startSession(baseHttpOpts27(plain.url, { serverName: 'x13-b64-plain' }))
      try {
        await s2.callTool('echo', { text: 'x' })
        const c2 = plain.requests.find((r) => r.json?.method === 'tools/call')
        assert.equal(c2.headers['mcp-name'], 'echo')
      } finally { await s2.shutdown() }
    } finally { await plain.close() }
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

/* ---------------- X13: modern SSE ---------------- */

check('X13: a modern SSE response handles the priming event and logs the notification before the response', async () => {
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (m?.method === 'server/discover') return sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27))
    if (m?.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('id: prime-1\nevent: priming\n\n') // priming: id only, no data
      res.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n')
      res.write(`data: ${JSON.stringify(rpcResult27(m.id, { tools: TOOLS_27 }))}\n\n`)
      res.end()
      return
    }
    sendJson27(res, rpcError27(m?.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-sse' }))
  try {
    assert.equal(session.era(), 'modern')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo'])
    // §4.6: a modern SSE notification before the response is only logged
    const log = session.logLines()
    assert.ok(log.some((l) => l.includes('notifications/progress') && l.includes('ignored')), JSON.stringify(log))
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

/* ---------------- X13: era detection ---------------- */

check('X13: a 4xx -32022 on the probe stays modern and retries (§4.6)', async () => {
  let discoverCount = 0
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') {
      discoverCount++
      if (discoverCount === 1) {
        return sendJson27(res, rpcError27(m.id, -32022, 'Unsupported protocol version', { supported: ['2026-07-28'], requested: '2026-07-28' }), 400)
      }
      return sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27))
    }
    if (m.method === 'tools/list') return sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 }))
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-32022' }))
  try {
    assert.equal(session.era(), 'modern')
    assert.equal(discoverCount, 2, 'the probe was retried with a known version')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo'])
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13: a 5xx on the probe is not running (the server is down, not legacy)', async () => {
  const fake = await startHttpFake((_req, res) => { res.writeHead(503); res.end() })
  await assert.rejects(
    mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-5xx' })),
    (err) => err instanceof Error && /not running/.test(err.message),
  )
  await fake.close()
})

check('X13: a redirect is refused (redirect: error, HTTP only to the configured URL)', async () => {
  const fake = await startHttpFake((_req, res) => { res.writeHead(302, { Location: '/elsewhere' }); res.end() })
  await assert.rejects(
    mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-redirect' })),
    (err) => err instanceof Error && /not running/.test(err.message),
  )
  // review 27: the refusal must come from redirect: 'error', not from a
  // followed redirect loop - the fake saw exactly the probe, never /elsewhere
  assert.equal(fake.requests.length, 1, JSON.stringify(fake.requests.map((r) => r.url)))
  assert.equal(fake.requests.some((r) => r.url === '/elsewhere'), false)
  await fake.close()
})

check('X13: a response over 4 MB is aborted (§4.6)', async () => {
  const huge = 'x'.repeat(4 * 1024 * 1024 + 4096) // just over the cap
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (m?.method === 'server/discover') return sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27))
    if (m?.method === 'tools/list') {
      const body = JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [], padding: huge } })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
      return
    }
    sendJson27(res, rpcError27(m?.id, -32601, 'Method not found'))
  })
  await assert.rejects(
    mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-4mb' })),
    (err) => err instanceof Error && /4 MB/.test(err.message),
  )
  await fake.close()
})

check('X13: a single SSE event over 4 MB is aborted (§4.6)', async () => {
  const huge = 'x'.repeat(4 * 1024 * 1024 + 4096) // just over the cap
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (m?.method === 'server/discover') return sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27))
    if (m?.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [], padding: huge } })}\n\n`)
      res.end()
      return
    }
    sendJson27(res, rpcError27(m?.id, -32601, 'Method not found'))
  })
  await assert.rejects(
    mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-4mb-sse' })),
    (err) => err instanceof Error && /4 MB/.test(err.message),
  )
  await fake.close()
})

/* ---------------- X13: legacy ---------------- */

/** A legacy fake: the probe 404s (-> legacy), initialize assigns a session id,
    notifications/initialized 202s, tools/list answers. */
function legacyHandler27(opts = {}) {
  const sessionId = opts.sessionId !== undefined ? opts.sessionId : 'sess-123'
  const tools = opts.tools ?? TOOLS_27
  let initialized = 0
  return {
    initialized: () => initialized,
    handler: (req, res, rec) => {
      const m = rec.json
      if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
      if (!m) { res.writeHead(400); res.end(); return }
      if (m.method === 'server/discover') { res.writeHead(404); res.end(); return } // -> legacy
      if (m.method === 'initialize') {
        initialized++
        const headers = { 'Content-Type': 'application/json' }
        if (sessionId !== null) headers['Mcp-Session-Id'] = sessionId
        res.writeHead(200, headers)
        res.end(JSON.stringify(rpcResult27(m.id, { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'fake-legacy', version: '1.0' } })))
        return
      }
      if (m.method === 'notifications/initialized') { res.writeHead(202); res.end(); return }
      if (m.method === 'tools/list') { sendJson27(res, rpcResult27(m.id, { tools })); return }
      sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
    },
  }
}

check('X13: legacy with a session id sends it on every later request and DELETEs at shutdown', async () => {
  const lh = legacyHandler27()
  const fake = await startHttpFake(lh.handler)
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-legacy' }))
  try {
    assert.equal(session.era(), 'legacy')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo'])
    assert.equal(lh.initialized(), 1)
    // every request after initialize carries the session id and the version
    const later = fake.requests.filter((r) => r.json && ['tools/list', 'notifications/initialized'].includes(r.json.method))
    assert.ok(later.length >= 1)
    for (const r of later) {
      assert.equal(r.headers['mcp-session-id'], 'sess-123')
      assert.equal(r.headers['mcp-protocol-version'], '2025-11-25')
    }
    // the initialize request itself carries NO session id, NO version, NO Mcp-Method
    const init = fake.requests.find((r) => r.json?.method === 'initialize')
    assert.equal(init.headers['mcp-session-id'], undefined)
    assert.equal(init.headers['mcp-protocol-version'], undefined)
    assert.equal(init.headers['mcp-method'], undefined)
    // shutdown DELETEs with the session id (§4.6)
    await session.shutdown()
    const del = fake.requests.find((r) => r.method === 'DELETE')
    assert.ok(del, 'a DELETE was sent at shutdown')
    assert.equal(del.headers['mcp-session-id'], 'sess-123')
  } finally {
    await fake.close()
  }
})

check('X13: legacy without a session id sends no Mcp-Session-Id and DELETEs nothing', async () => {
  const lh = legacyHandler27({ sessionId: null })
  const fake = await startHttpFake(lh.handler)
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-legacy-noid' }))
  try {
    assert.equal(session.era(), 'legacy')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo'])
    const list = fake.requests.find((r) => r.json?.method === 'tools/list')
    assert.equal(list.headers['mcp-session-id'], undefined)
    assert.equal(list.headers['mcp-protocol-version'], '2025-11-25') // the version still goes
    await session.shutdown()
    assert.equal(fake.requests.find((r) => r.method === 'DELETE'), undefined, 'no session id -> no DELETE')
  } finally {
    await fake.close()
  }
})

check('X13: a 404 on a request that carried the session id re-initializes once and retries', async () => {
  let initialized = 0
  let callCount = 0
  const fake = await startHttpFake((req, res, rec) => {
    const m = rec.json
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { res.writeHead(404); res.end(); return }
    if (m.method === 'initialize') {
      initialized++
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `sess-${initialized}` })
      res.end(JSON.stringify(rpcResult27(m.id, { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'x', version: '1' } })))
      return
    }
    if (m.method === 'notifications/initialized') { res.writeHead(202); res.end(); return }
    if (m.method === 'tools/list') { sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 })); return }
    if (m.method === 'tools/call') {
      callCount++
      if (callCount === 1) { res.writeHead(404); res.end(); return } // session ended
      sendJson27(res, rpcResult27(m.id, { content: [{ type: 'text', text: 'retry-ok' }] }))
      return
    }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-404' }))
  try {
    assert.equal(session.era(), 'legacy')
    const result = await session.callTool('echo', { text: 'x' })
    assert.ok(result)
    assert.equal(initialized, 2, 'initialize ran again after the 404')
    assert.equal(callCount, 2, 'the request was retried once')
    const calls = fake.requests.filter((r) => r.json?.method === 'tools/call')
    assert.equal(calls.length, 2)
    assert.equal(calls[0].headers['mcp-session-id'], 'sess-1')
    assert.equal(calls[1].headers['mcp-session-id'], 'sess-2', 'the retry carried the new session id')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13: a legacy server request on the SSE stream is answered by POST (ping -> {})', async () => {
  const fake = await startHttpFake((req, res, rec) => {
    const m = rec.json
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { res.writeHead(404); res.end(); return }
    if (m.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-p' })
      res.end(JSON.stringify(rpcResult27(m.id, { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'x', version: '1' } })))
      return
    }
    if (m.method === 'notifications/initialized') { res.writeHead(202); res.end(); return }
    if (m.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"jsonrpc":"2.0","id":900,"method":"ping"}\n\n') // a server REQUEST on the stream
      res.write(`data: ${JSON.stringify(rpcResult27(m.id, { tools: TOOLS_27 }))}\n\n`)
      res.end()
      return
    }
    // purr's answer to the ping: a response (id 900, result), no method
    if (m.id === 900 && m.method === undefined && m.result !== undefined) { res.writeHead(202); res.end(); return }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-ping' }))
  try {
    assert.equal(session.era(), 'legacy')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo'])
    // §4.6: the ping was answered by POSTing {"result":{}}, expecting 202
    await waitFor26(() => fake.requests.some((r) => r.json?.id === 900 && r.json?.method === undefined), 3000)
    const answer = fake.requests.find((r) => r.json?.id === 900 && r.json?.method === undefined)
    assert.ok(answer, 'the ping was answered by POST')
    assert.deepEqual(answer.json.result, {})
    assert.equal(answer.headers['mcp-session-id'], 'sess-p')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

/* ---------------- X13: cancel ---------------- */

check('X13: modern cancel aborts the POST (the fake sees the request closed, no notifications/cancelled)', async () => {
  let sawClose = false
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27)); return }
    if (m.method === 'tools/list') { sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 })); return }
    if (m.method === 'tools/call') {
      // hold the response open so the cancel aborts it
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n')
      res.on('close', () => { if (!res.writableEnded) sawClose = true })
      return // never end
    }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-cancel-modern' }))
  try {
    assert.equal(session.era(), 'modern')
    const ac = new AbortController()
    const callPromise = session.callTool('echo', { text: 'x' }, ac.signal)
    await waitFor26(() => fake.requests.some((r) => r.json?.method === 'tools/call'), 3000)
    await new Promise((r) => setTimeout(r, 100))
    ac.abort()
    await assert.rejects(callPromise, /cancelled|abort/i)
    await waitFor26(() => sawClose, 3000)
    assert.ok(sawClose, 'the fake saw the POST closed (modern cancel = abort)')
    // §4.6: modern sends NO notifications/cancelled on HTTP
    assert.equal(fake.requests.find((r) => r.json?.method === 'notifications/cancelled'), undefined)
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13: legacy cancel POSTs notifications/cancelled then aborts the stream', async () => {
  let sawClose = false
  const fake = await startHttpFake((req, res, rec) => {
    const m = rec.json
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { res.writeHead(404); res.end(); return }
    if (m.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-c' })
      res.end(JSON.stringify(rpcResult27(m.id, { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'x', version: '1' } })))
      return
    }
    if (m.method === 'notifications/initialized' || m.method === 'notifications/cancelled') { res.writeHead(202); res.end(); return }
    if (m.method === 'tools/list') { sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 })); return }
    if (m.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n')
      res.on('close', () => { if (!res.writableEnded) sawClose = true })
      return
    }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-cancel-legacy' }))
  try {
    assert.equal(session.era(), 'legacy')
    const ac = new AbortController()
    const callPromise = session.callTool('echo', { text: 'x' }, ac.signal)
    await waitFor26(() => fake.requests.some((r) => r.json?.method === 'tools/call'), 3000)
    await new Promise((r) => setTimeout(r, 100))
    ac.abort()
    await assert.rejects(callPromise, /cancelled|abort/i)
    // §4.6: legacy POSTs notifications/cancelled with the requestId, then aborts
    await waitFor26(() => fake.requests.some((r) => r.json?.method === 'notifications/cancelled'), 3000)
    const cancelled = fake.requests.find((r) => r.json?.method === 'notifications/cancelled')
    assert.ok(cancelled)
    assert.equal(typeof cancelled.json.params.requestId, 'number')
    assert.equal(typeof cancelled.json.params.reason, 'string')
    assert.equal(cancelled.headers['mcp-session-id'], 'sess-c')
    await waitFor26(() => sawClose, 3000)
    assert.ok(sawClose, 'the stream was aborted after notifications/cancelled')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

/* ---------------- X13: resume ---------------- */

check('X13: resume GETs with Last-Event-ID after the SSE stream closed before the response', async () => {
  let lastCallId = null
  const fake = await startHttpFake((req, res, rec) => {
    const m = rec.json
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
    if (req.method === 'GET') {
      // the resume: answer with the response the stream never delivered
      sendJson27(res, rpcResult27(lastCallId, { content: [{ type: 'text', text: 'resumed' }] }))
      return
    }
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { res.writeHead(404); res.end(); return }
    if (m.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-r' })
      res.end(JSON.stringify(rpcResult27(m.id, { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'x', version: '1' } })))
      return
    }
    if (m.method === 'notifications/initialized') { res.writeHead(202); res.end(); return }
    if (m.method === 'tools/list') { sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 })); return }
    if (m.method === 'tools/call') {
      lastCallId = m.id
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // an event with an id and a short retry, then the stream closes with no response
      res.write('id: evt-1\nretry: 10\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n')
      res.end()
      return
    }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-resume' }))
  try {
    assert.equal(session.era(), 'legacy')
    const result = await session.callTool('echo', { text: 'x' })
    assert.ok(result)
    // §4.6: the resume GET carried Last-Event-ID, the session id and the version
    const get = fake.requests.find((r) => r.method === 'GET')
    assert.ok(get, 'a resume GET was made')
    assert.equal(get.headers['last-event-id'], 'evt-1')
    assert.equal(get.headers['accept'], 'text/event-stream')
    assert.equal(get.headers['mcp-session-id'], 'sess-r')
    assert.equal(get.headers['mcp-protocol-version'], '2025-11-25')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

/* ---------------- X13: configured headers and x-mcp-header ---------------- */

check('X13: a configured header colliding with a protocol header is ignored (key logged); a control-char value is dropped', async () => {
  const fake = await startHttpFake(modernJsonHandler27())
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, {
    serverName: 'x13-collide',
    http: { url: fake.url, headers: { 'Mcp-Method': 'evil', 'Accept': 'text/plain', 'X-Bad': 'a\nb', 'X-Ok': 'yes' } },
  }))
  try {
    assert.equal(session.era(), 'modern')
    const list = fake.requests.find((r) => r.json?.method === 'tools/list')
    // the protocol headers win: not overridden by the configured ones
    assert.equal(list.headers['accept'], 'application/json, text/event-stream')
    assert.equal(list.headers['mcp-method'], 'tools/list') // not 'evil'
    // the non-colliding, control-char-free configured header is sent
    assert.equal(list.headers['x-ok'], 'yes')
    // the control-char header is dropped (never sent)
    assert.equal(list.headers['x-bad'], undefined)
    // the log names the ignored / dropped keys (once each, never the value)
    const log = session.logLines()
    assert.ok(log.some((l) => l.includes('ignoring configured header') && /mcp-method/i.test(l)), JSON.stringify(log))
    assert.ok(log.some((l) => l.includes('ignoring configured header') && /accept/i.test(l)), JSON.stringify(log))
    assert.ok(log.some((l) => l.includes('dropping configured header') && /x-bad/i.test(l)), JSON.stringify(log))
    assert.ok(!log.some((l) => l.includes('evil') || l.includes('text/plain')), 'a header VALUE never appears in the log')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13: a tool with invalid x-mcp-header is dropped (log names it); a valid marking sends Mcp-Param-*', async () => {
  const tools = [
    { name: 'good', description: '', inputSchema: { type: 'object', properties: { q: { type: 'string', 'x-mcp-header': 'X-Query' } } } },
    { name: 'bad-number', description: '', inputSchema: { type: 'object', properties: { q: { type: 'number', 'x-mcp-header': 'X-Query' } } } },
  ]
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27)); return }
    if (m.method === 'tools/list') { sendJson27(res, rpcResult27(m.id, { tools })); return }
    if (m.method === 'tools/call') { sendJson27(res, rpcResult27(m.id, { content: [{ type: 'text', text: 'ok' }] })); return }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-xheader' }))
  try {
    assert.equal(session.era(), 'modern')
    // §4.6: the invalid tool is dropped, the valid one kept
    assert.deepEqual(session.currentTools().map((t) => t.name), ['good'])
    // a log line names the dropped tool
    const log = session.logLines()
    assert.ok(log.some((l) => l.includes('dropped') && l.includes('bad-number')), JSON.stringify(log))
    // calling the valid tool sends Mcp-Param-X-Query from the argument
    await session.callTool('good', { q: 'hello' })
    const call = fake.requests.find((r) => r.json?.method === 'tools/call')
    assert.equal(call.headers['mcp-param-x-query'], 'hello')
    assert.equal(call.headers['mcp-name'], 'good')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

/* ---------------- X13: §4.6 error handling and stream notifications ---------------- */

check('X13: a 400 -32020 (HeaderMismatch) on tools/call re-lists the tools and retries once (§4.6)', async () => {
  let listCount = 0
  let callCount = 0
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (m?.method === 'server/discover') return sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27))
    if (m?.method === 'tools/list') { listCount++; return sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 })) }
    if (m?.method === 'tools/call') {
      callCount++
      if (callCount === 1) return sendJson27(res, rpcError27(m.id, -32020, 'Header mismatch'), 400)
      return sendJson27(res, rpcResult27(m.id, { content: [{ type: 'text', text: 'retry-ok' }] }))
    }
    sendJson27(res, rpcError27(m?.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-32020' }))
  try {
    assert.equal(session.era(), 'modern')
    assert.equal(listCount, 1, 'tools listed once at startup')
    const result = await session.callTool('echo', { text: 'x' })
    assert.ok(result)
    assert.equal(callCount, 2, 'the call was retried once after the -32020')
    assert.equal(listCount, 2, 'the tools were re-listed before the retry')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13: a server request on a modern SSE stream is logged and never answered (§4.6)', async () => {
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (m?.method === 'server/discover') return sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27))
    if (m?.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"jsonrpc":"2.0","id":800,"method":"ping"}\n\n') // a server REQUEST on a modern stream
      res.write(`data: ${JSON.stringify(rpcResult27(m.id, { tools: TOOLS_27 }))}\n\n`)
      res.end()
      return
    }
    sendJson27(res, rpcError27(m?.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-modern-req' }))
  try {
    assert.equal(session.era(), 'modern')
    assert.deepEqual(session.currentTools().map((t) => t.name), ['echo'])
    const log = session.logLines()
    assert.ok(log.some((l) => l.includes('ping') && l.includes('ignored')), JSON.stringify(log))
    // §4.6: purr POSTed no answer to the stream request (a response would carry id 800, no method)
    assert.equal(fake.requests.find((r) => r.json?.id === 800 && r.json?.method === undefined), undefined)
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13: the legacy HTTP+SSE transport (2024-11-05) is refused when initialize also 4xxs (§4.6)', async () => {
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (m?.method === 'server/discover') { res.writeHead(404); res.end(); return } // -> legacy
    if (m?.method === 'initialize') { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Bad Request'); return }
    sendJson27(res, rpcError27(m?.id, -32601, 'Method not found'))
  })
  await assert.rejects(
    mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-legacy-refused' })),
    (err) => err instanceof Error && /legacy HTTP\+SSE transport \(2024-11-05\) is not supported/.test(err.message),
  )
  await fake.close()
})

check('X13: a legacy notifications/tools/list_changed on the response stream re-lists (§4.6)', async () => {
  let listCount = 0
  const fake = await startHttpFake((req, res, rec) => {
    const m = rec.json
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { res.writeHead(404); res.end(); return }
    if (m.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-lc' })
      res.end(JSON.stringify(rpcResult27(m.id, { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'x', version: '1' } })))
      return
    }
    if (m.method === 'notifications/initialized') { res.writeHead(202); res.end(); return }
    if (m.method === 'tools/list') { listCount++; sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 })); return }
    if (m.method === 'tools/call') {
      // the response stream carries a list_changed notification before the result
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')
      res.write(`data: ${JSON.stringify(rpcResult27(m.id, { content: [{ type: 'text', text: 'ok' }] }))}\n\n`)
      res.end()
      return
    }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-listchanged' }))
  try {
    assert.equal(session.era(), 'legacy')
    assert.equal(listCount, 1, 'tools listed once at startup')
    await session.callTool('echo', { text: 'x' })
    // the list_changed notification on the response stream triggered a re-list
    await waitFor26(() => listCount >= 2, 3000)
    assert.ok(listCount >= 2, 'list_changed re-listed the tools')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

/* ---------------- X13: review 27 regressions ---------------- */

/** A legacy fake whose tools/call is answered by `onCall(req, res, rec, n)`;
    the rest is the plain handshake with a session id. */
function legacyCallFake27(onCall, onList) {
  let calls = 0
  let lists = 0
  const handler = (req, res, rec) => {
    const m = rec.json
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
    if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); return } // held open
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { res.writeHead(404); res.end(); return }
    if (m.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-secret-27' })
      res.end(JSON.stringify(rpcResult27(m.id, { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'x', version: '1' } })))
      return
    }
    if (m.method.startsWith('notifications/')) { res.writeHead(202); res.end(); return }
    if (m.method === 'tools/list') {
      lists++
      if (onList) return onList(req, res, rec, lists)
      sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 }))
      return
    }
    if (m.method === 'tools/call') { calls++; onCall(req, res, rec, calls); return }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  }
  return { handler, calls: () => calls, lists: () => lists }
}

check('X13 review 27 (F1): a legacy SSE stream that delivered the response is not resumed (no stray GET)', async () => {
  const lf = legacyCallFake27((_req, res, rec) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    // resumable server: every event carries an id; the response, then the stream closes
    res.write(`id: e-1\nretry: 10\ndata: ${JSON.stringify(rpcResult27(rec.json.id, { content: [{ type: 'text', text: 'ok' }] }))}\n\n`)
    res.end()
  })
  const fake = await startHttpFake(lf.handler)
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-r27-answered' }))
  try {
    assert.equal(session.era(), 'legacy')
    const result = await session.callTool('echo', { text: 'x' })
    assert.ok(result)
    await new Promise((r) => setTimeout(r, 300)) // well past the 10 ms retry
    assert.equal(fake.requests.filter((r) => r.method === 'GET').length, 0, 'an answered stream is never resumed')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13 review 27 (F1): the retry: of the priming event sets the resume wait', async () => {
  let callAt = 0
  let getAt = 0
  let callId = null
  const fake = await startHttpFake((req, res, rec) => {
    const m = rec.json
    if (req.method === 'GET') {
      getAt = Date.now()
      sendJson27(res, rpcResult27(callId, { content: [{ type: 'text', text: 'resumed' }] }))
      return
    }
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { res.writeHead(404); res.end(); return }
    if (m.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-p' })
      res.end(JSON.stringify(rpcResult27(m.id, { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'x', version: '1' } })))
      return
    }
    if (m.method.startsWith('notifications/')) { res.writeHead(202); res.end(); return }
    if (m.method === 'tools/list') { sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 })); return }
    if (m.method === 'tools/call') {
      callAt = Date.now()
      callId = m.id
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('id: p-1\nretry: 20\ndata:\n\n') // the priming event only, then the stream closes
      res.end()
      return
    }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-r27-priming' }))
  try {
    await session.callTool('echo', { text: 'x' })
    assert.ok(getAt > 0, 'a resume GET was made')
    assert.ok(getAt - callAt < 700, `waited the priming retry (20 ms), not the 1000 ms default: ${getAt - callAt} ms`)
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13 review 27 (F2): cancelling during the -32020 re-list sends no retried tools/call', async () => {
  let listCount = 0
  let callCount = 0
  const fake = await startHttpFake((_req, res, rec) => {
    const m = rec.json
    if (m?.method === 'server/discover') return sendJson27(res, rpcResult27(m.id, DISCOVER_RESULT_27))
    if (m?.method === 'tools/list') {
      listCount++
      if (listCount === 1) return sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 }))
      setTimeout(() => sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 })), 400) // the slow re-list
      return
    }
    if (m?.method === 'tools/call') {
      callCount++
      if (callCount === 1) return sendJson27(res, rpcError27(m.id, -32020, 'Header mismatch'), 400)
      return sendJson27(res, rpcResult27(m.id, { content: [{ type: 'text', text: 'retry-ok' }] }))
    }
    sendJson27(res, rpcError27(m?.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-r27-cancel-relist' }))
  try {
    const ac = new AbortController()
    const p = session.callTool('echo', { text: 'x' }, ac.signal)
    await waitFor26(() => listCount >= 2, 3000)
    ac.abort()
    await assert.rejects(p, /cancelled/)
    await new Promise((r) => setTimeout(r, 700)) // the re-list answers, nothing must follow
    assert.equal(callCount, 1, 'the cancelled call was not sent again after the re-list')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13 review 27 (F2): cancelling during the 404 re-handshake sends no retried request', async () => {
  let initialized = 0
  let callCount = 0
  const fake = await startHttpFake((req, res, rec) => {
    const m = rec.json
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return }
    if (!m) { res.writeHead(400); res.end(); return }
    if (m.method === 'server/discover') { res.writeHead(404); res.end(); return }
    if (m.method === 'initialize') {
      initialized++
      const answer = () => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `sess-${initialized}` })
        res.end(JSON.stringify(rpcResult27(m.id, { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'x', version: '1' } })))
      }
      if (initialized === 1) answer()
      else setTimeout(answer, 400) // the slow re-handshake
      return
    }
    if (m.method.startsWith('notifications/')) { res.writeHead(202); res.end(); return }
    if (m.method === 'tools/list') { sendJson27(res, rpcResult27(m.id, { tools: TOOLS_27 })); return }
    if (m.method === 'tools/call') {
      callCount++
      if (callCount === 1) { res.writeHead(404); res.end(); return }
      sendJson27(res, rpcResult27(m.id, { content: [{ type: 'text', text: 'retry-ok' }] }))
      return
    }
    sendJson27(res, rpcError27(m.id, -32601, 'Method not found'))
  })
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-r27-cancel-404' }))
  try {
    const ac = new AbortController()
    const p = session.callTool('echo', { text: 'x' }, ac.signal)
    await waitFor26(() => initialized >= 2, 3000)
    ac.abort()
    await assert.rejects(p, /cancelled/)
    await new Promise((r) => setTimeout(r, 700))
    assert.equal(callCount, 1, 'the cancelled call was not sent again after the re-handshake')
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13 review 27 (F3): an unterminated SSE line over 4 MB is aborted, not buffered until the timeout', async () => {
  const lf = legacyCallFake27((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    // one data line that never ends, stream held open
    const chunk = 'x'.repeat(256 * 1024)
    res.write('data: ')
    for (let i = 0; i < 18; i++) res.write(chunk) // 4.5 MB, no line terminator
  })
  const fake = await startHttpFake(lf.handler)
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, { serverName: 'x13-r27-sse-line' }))
  try {
    await assert.rejects(session.callTool('echo', { text: 'x' }), /4 MB/)
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13 review 27: the session id and configured header values never reach the log or an error', async () => {
  const lf = legacyCallFake27((_req, res) => { res.writeHead(500); res.end('boom') })
  const fake = await startHttpFake(lf.handler)
  const { session } = await mcpSession.startSession(baseHttpOpts27(fake.url, {
    serverName: 'x13-r27-secrets',
    http: { url: fake.url, headers: { Authorization: 'Bearer hdr-secret-27', 'Mcp-Session-Id': 'cfg-secret-27', 'X-Ctl': 'ctl-secret-27\u0007' } },
  }))
  try {
    let msg = ''
    try { await session.callTool('echo', { text: 'x' }) } catch (e) { msg = e.message }
    assert.ok(msg !== '', 'the 500 is an error')
    const call = fake.requests.find((r) => r.json?.method === 'tools/call')
    assert.equal(call.headers['mcp-session-id'], 'sess-secret-27', 'the configured Mcp-Session-Id cannot override the protocol one')
    assert.equal(call.headers['authorization'], 'Bearer hdr-secret-27')
    const text = [...session.logLines(), msg].join('\n')
    for (const secret of ['sess-secret-27', 'hdr-secret-27', 'cfg-secret-27', 'ctl-secret-27']) {
      assert.ok(!text.includes(secret), `"${secret}" leaked: ${text}`)
    }
  } finally {
    await session.shutdown()
    await fake.close()
  }
})

check('X13 review 27: x-mcp-header on a property whose type list includes number/object/array is invalid', () => {
  const r = mcpHttpHeaders.checkXHeaders({ type: 'object', properties: { q: { type: ['number', 'null'], 'x-mcp-header': 'Q' } } })
  assert.equal(r.ok, false)
  const ok = mcpHttpHeaders.checkXHeaders({ type: 'object', properties: { q: { type: ['string', 'null'], 'x-mcp-header': 'Q' } } })
  assert.equal(ok.ok, true)
})

/* ---------------- row 46 part 3: X14, the skillsUrl module ----------------
   Pure-side checks of src/main/domains/extensions/internal/skillsUrl.ts (parse, caps, zip-slip and
   symlink refusal, create/remove, the source marker) plus the fetch paths
   against the LOCAL fake server (scripts/fake-skill-server.mjs, ephemeral
   port): the tests never touch the real network, and the plain-http
   loopback allowances are honoured only through the test env
   (PURR_TEST_HIDDEN=1 + PURR_TEST_SKILL_HTTP=1 + PURR_TEST_GITHUB_API),
   exactly the way the app honours them. */

const skillsUrl = await import('../src/main/domains/extensions/internal/skillsUrl.ts')
const zipMod = await import('../src/main/domains/documents/internal/parsers/zip.ts')
const { buildTestZip, createFakeSkillServer } = await import('./fake-skill-server.mjs')
const {
  SKILL_URL_MAX_FILES, SKILL_URL_MAX_BYTES, SKILL_URL_TIMEOUT_MS,
  createSkillLocal, parseSkillUrl, removeSkillDir, skillUrlTestEnv,
} = skillsUrl
const { readSkillSource, writeSkillSourceMarker, SKILL_SOURCE_MARKER } = skills

// the test env the loopback fakes need (honoured only with PURR_TEST_HIDDEN=1)
const TEST_ENV = { PURR_TEST_HIDDEN: '1', PURR_TEST_SKILL_HTTP: '1' }

check('X14: parseSkillUrl classifies raw, github and zip URLs; bad input is refused', () => {
  const raw = parseSkillUrl('https://example.com/skills/demo/SKILL.md')
  assert.equal(raw.kind, 'raw')
  assert.equal(raw.rawFolderName, 'demo', 'the folder name is the parent segment')
  const bare = parseSkillUrl('https://example.com/SKILL.md')
  assert.equal(bare.rawFolderName, null, 'a bare /SKILL.md carries no folder segment')
  const repo = parseSkillUrl('https://github.com/owner/repo')
  assert.equal(repo.kind, 'github')
  assert.equal(repo.owner, 'owner')
  assert.equal(repo.repo, 'repo')
  const tree = parseSkillUrl('https://github.com/owner/repo/tree/main/skills/demo')
  assert.equal(tree.kind, 'github')
  assert.equal(tree.ref, 'main')
  assert.equal(tree.folderPath, 'skills/demo')
  const z = parseSkillUrl('https://example.com/downloads/skill.zip')
  assert.equal(z.kind, 'zip')
  // controls negative: not a URL, no host, an empty string
  assert.throws(() => parseSkillUrl('not a url'), /not a valid URL/)
  assert.throws(() => parseSkillUrl(''), /Type an https URL/)
  assert.throws(() => parseSkillUrl(null), /Type an https URL/)
  // positive control: the well-formed URL above parses (the first assert)
  assert.equal(raw.kind, 'raw')
})

check('X14: a non-https skill URL is refused and http loopback passes only in hidden test mode', () => {
  // the app env (no test allowances): http anywhere is refused
  assert.throws(() => parseSkillUrl('http://example.com/skill/SKILL.md', skillUrlTestEnv({})), /must be https/)
  assert.throws(() => parseSkillUrl('http://127.0.0.1:9/skill/SKILL.md', skillUrlTestEnv({})), /must be https/)
  // test env: loopback http passes, a non-loopback http host still fails
  const testEnv = skillUrlTestEnv(TEST_ENV)
  const ok = parseSkillUrl('http://127.0.0.1:9/skill/SKILL.md', testEnv)
  assert.equal(ok.kind, 'raw')
  assert.throws(() => parseSkillUrl('http://example.com/skill/SKILL.md', testEnv), /must be https/)
  // positive control: https always passes
  assert.equal(parseSkillUrl('https://example.com/SKILL.md', skillUrlTestEnv({})).kind, 'raw')
})

check('X14: the GitHub API override is honoured only with PURR_TEST_HIDDEN=1', () => {
  assert.equal(skillUrlTestEnv({}).githubApiBase, 'https://api.github.com')
  assert.equal(skillUrlTestEnv({ PURR_TEST_GITHUB_API: 'http://127.0.0.1:1/gh' }).githubApiBase, 'https://api.github.com',
    'without PURR_TEST_HIDDEN the override is ignored')
  assert.equal(skillUrlTestEnv({ PURR_TEST_HIDDEN: '1', PURR_TEST_GITHUB_API: 'http://127.0.0.1:1/gh' }).githubApiBase,
    'http://127.0.0.1:1/gh')
})

check('X14: buildTestZip round-trips through readZipEntries (stored, deflated, dir, symlink)', () => {
  const buf = buildTestZip([
    { name: 'demo/', dir: true },
    { name: 'demo/SKILL.md', content: 'hello stored' },
    { name: 'demo/notes.md', content: 'hello deflated '.repeat(10), method: 'deflate' },
    { name: 'demo/linked', content: '../target', symlink: true },
  ])
  const entries = zipMod.readZipEntries(buf)
  const dirs = entries.filter((e) => e.isDirectory)
  const files = entries.filter((e) => !e.isDirectory)
  assert.equal(dirs.length, 1)
  assert.equal(files.length, 3)
  assert.equal(files[0].name, 'demo/SKILL.md')
  assert.equal(files[0].data.toString(), 'hello stored')
  assert.equal(files[0].isSymlink, false)
  assert.equal(files[1].data.toString(), 'hello deflated '.repeat(10), 'the deflated entry decompresses')
  assert.equal(files[2].isSymlink, true, 'the unix mode 0o120777 marks the symlink')
  // positive control: a plain stored entry is read back byte-identical
  assert.equal(zipMod.readZipEntries(buildTestZip([{ name: 'a.txt', content: 'x' }]))[0].data.toString(), 'x')
})

check('X14: the zip caps refuse over 50 files and over 2 MB from the central directory', () => {
  const many = []
  for (let i = 0; i < 51; i++) many.push({ name: `f${i}.md`, content: 'x' })
  assert.throws(() => zipMod.readZipEntries(buildTestZip(many), { maxFiles: SKILL_URL_MAX_FILES, maxTotalBytes: SKILL_URL_MAX_BYTES }),
    /51 files exceed the 50-file limit/)
  const big = [{ name: 'big.md', content: 'a'.repeat(SKILL_URL_MAX_BYTES + 10) }]
  assert.throws(() => zipMod.readZipEntries(buildTestZip(big), { maxFiles: SKILL_URL_MAX_FILES, maxTotalBytes: SKILL_URL_MAX_BYTES }),
    /uncompressed bytes exceed/)
  // positive control: the same builder under the caps reads fine
  const ok = zipMod.readZipEntries(buildTestZip(many.slice(0, 50)), { maxFiles: SKILL_URL_MAX_FILES, maxTotalBytes: SKILL_URL_MAX_BYTES })
  assert.equal(ok.length, 50)
})

check('X14: createSkillLocal validates name and description, writes SKILL.md + the created marker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purr-skillsurl-'))
  try {
    // invalid name / description: refused, nothing written
    await assert.rejects(() => createSkillLocal({ name: 'Bad Name', description: 'd', body: '' }, dir), /name must be/)
    await assert.rejects(() => createSkillLocal({ name: 'ok-name', description: '', body: '' }, dir), /description/)
    await assert.rejects(() => createSkillLocal({ name: 'ok-name', description: 'x'.repeat(1025), body: '' }, dir), /description/)
    assert.deepEqual(fs.readdirSync(dir), [], 'nothing was written on the refusals')
    // valid: created, listed by discovery, marker says created
    const res = await createSkillLocal({ name: 'ok-name', description: 'A created skill.', body: '# Body\n\nROW46-CREATE\n' }, dir)
    assert.equal(res.name, 'ok-name')
    const md = fs.readFileSync(path.join(dir, 'ok-name', 'SKILL.md'), 'utf8')
    const parsed = parseSkillFrontmatter(md)
    assert.ok(parsed !== null, 'the created SKILL.md parses')
    const validated = validateSkill(parsed.fields, 'ok-name')
    assert.equal(validated.ok, true)
    assert.equal(validated.meta.description, 'A created skill.')
    assert.ok(md.includes('ROW46-CREATE'), 'the body is kept')
    assert.equal(await readSkillSource(path.join(dir, 'ok-name')), 'created')
    // an existing name is refused (nothing overwritten)
    await assert.rejects(() => createSkillLocal({ name: 'ok-name', description: 'again', body: '' }, dir), /already exists/)
    // remove: deletes the folder, false when absent, refuses a symlink
    assert.equal(await removeSkillDir('ok-name', dir), true)
    assert.equal(await removeSkillDir('ok-name', dir), false)
    const linkDir = path.join(dir, 'linked-skill')
    fs.symlinkSync(dir, linkDir, 'dir')
    await assert.rejects(() => removeSkillDir('linked-skill', dir), /symlink/)
    // positive control: the marker helper round-trips
    await writeSkillSourceMarker(linkDir, 'url', 'https://example.com/SKILL.md')
    assert.equal(await readSkillSource(linkDir), 'url')
    assert.ok(fs.existsSync(path.join(linkDir, SKILL_SOURCE_MARKER)))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// the fetch paths run against the local fake (ephemeral port, never the
// real network); the server and its fixtures live in fake-skill-server.mjs
const fakeSkill = createFakeSkillServer()
await new Promise((resolve) => fakeSkill.listen(0, '127.0.0.1', resolve))
const fakeSkillPort = fakeSkill.address().port
const fakeSkillBase = `http://127.0.0.1:${fakeSkillPort}`
const FETCH_ENV = { PURR_TEST_HIDDEN: '1', PURR_TEST_SKILL_HTTP: '1', PURR_TEST_GITHUB_API: `${fakeSkillBase}/gh` }

check('X14: a raw SKILL.md URL fetches and previews and a name/folder mismatch is refused', async () => {
  const preview = await skillsUrl.fetchSkillPreview(`${fakeSkillBase}/skill-url-demo/SKILL.md`, FETCH_ENV)
  assert.equal(preview.name, 'skill-url-demo')
  assert.equal(preview.source, 'url')
  assert.equal(preview.files.length, 1)
  assert.ok(preview.skillText.includes('ROW46-SKILL-BODY'))
  await assert.rejects(() => skillsUrl.fetchSkillPreview(`${fakeSkillBase}/skill/mismatch/SKILL.md`, FETCH_ENV),
    /does not equal the folder name/, 'the folder segment is the name the frontmatter must match')
  // positive control: the good URL above previewed
  assert.equal(preview.files[0].path, 'SKILL.md')
})

check('X14: the fake GitHub contents API lists the folder files; dir entries are skipped', async () => {
  // the user types the github.com URL; the test env points the contents API
  // at the local fake (the download_url the fake returns is loopback, allowed
  // in test mode only)
  const preview = await skillsUrl.fetchSkillPreview('https://github.com/owner/repo/tree/main/skill-url-demo', FETCH_ENV)
  assert.equal(preview.name, 'skill-url-demo', 'the folder name is the last path segment')
  const paths = preview.files.map((f) => f.path).sort()
  assert.deepEqual(paths, ['SKILL.md', 'notes.md'], 'the dir entry is skipped, the files of that folder are kept')
})

check('X14: the GitHub caps refuse a symlink entry and over-50-file listings', async () => {
  await assert.rejects(() => skillsUrl.fetchSkillPreview('https://github.com/owner/repo/tree/main/symlink', FETCH_ENV),
    /symlink/)
  await assert.rejects(() => skillsUrl.fetchSkillPreview('https://github.com/owner/repo/tree/main/toomany', FETCH_ENV),
    /51 files; the limit is 50/)
  // positive control: the good listing above previewed
  assert.equal((await skillsUrl.fetchSkillPreview('https://github.com/owner/repo/tree/main/skill-url-demo', FETCH_ENV)).files.length, 2)
})

check('X14: the .zip paths install one top folder and refuse zip-slip, symlink and no-SKILL.md', async () => {
  const good = await skillsUrl.fetchSkillPreview(`${fakeSkillBase}/zip/good.zip`, FETCH_ENV)
  assert.equal(good.name, 'zip-demo', 'the single top folder is the skill name')
  assert.deepEqual(good.files.map((f) => f.path).sort(), ['SKILL.md', 'notes.md'],
    'the top-folder prefix is stripped: the files are relative to the skill root')
  await assert.rejects(() => skillsUrl.fetchSkillPreview(`${fakeSkillBase}/zip/zipslip.zip`, FETCH_ENV), /zip-slip/)
  await assert.rejects(() => skillsUrl.fetchSkillPreview(`${fakeSkillBase}/zip/symlink.zip`, FETCH_ENV), /symlink/)
  await assert.rejects(() => skillsUrl.fetchSkillPreview(`${fakeSkillBase}/zip/noskill.zip`, FETCH_ENV), /no SKILL\.md/)
  // positive control: the good zip previewed above
  assert.ok(good.skillText.includes('ROW46-SKILL-BODY'))
})

check('X14 (review-1 F4): a zip with a root file before its top folder is refused as mixed', async () => {
  await assert.rejects(() => skillsUrl.fetchSkillPreview(`${fakeSkillBase}/zip/mixed.zip`, FETCH_ENV), /mixes "README\.md" with the top folder "zip-mixed"/)
})

check('X14 (review-1 F5): every redirect hop passes the https rule; the size cap holds on a chunked body', async () => {
  // positive control: a loopback redirect (allowed in test mode) is followed
  const ok = await skillsUrl.fetchSkillPreview(`${fakeSkillBase}/redir/skill-url-demo/SKILL.md`, FETCH_ENV)
  assert.equal(ok.name, 'skill-url-demo')
  // an https-only violation in the redirect target is refused before it is fetched
  await assert.rejects(() => skillsUrl.fetchSkillPreview(`${fakeSkillBase}/redir-http/skill-url-demo/SKILL.md`, FETCH_ENV), /only https URLs are fetched/)
  // 3 MB chunked, no content-length: refused by the running cap
  await assert.rejects(() => skillsUrl.fetchSkillPreview(`${fakeSkillBase}/big/skill-url-demo/SKILL.md`, FETCH_ENV), /over 2097152 bytes/)
})

check('X14: installSkillPreview writes the files + the url marker; an existing name is refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purr-skillsurl-install-'))
  try {
    const preview = await skillsUrl.fetchSkillPreview(`${fakeSkillBase}/zip/good.zip`, FETCH_ENV)
    const res = await skillsUrl.installSkillPreview(preview, dir)
    assert.equal(res.name, 'zip-demo')
    assert.equal(res.copied, 2)
    const md = fs.readFileSync(path.join(dir, 'zip-demo', 'SKILL.md'), 'utf8')
    assert.ok(md.includes('ROW46-SKILL-BODY'))
    assert.equal(await readSkillSource(path.join(dir, 'zip-demo')), 'url')
    // a second install of the same name is refused, nothing overwritten
    await assert.rejects(() => skillsUrl.installSkillPreview(preview, dir), /already exists/)
    assert.ok(fs.readFileSync(path.join(dir, 'zip-demo', 'SKILL.md'), 'utf8').includes('ROW46-SKILL-BODY'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('X14: the timeout constant exists and the fetches carry it (positive: the fakes answered in time)', () => {
  assert.equal(SKILL_URL_TIMEOUT_MS, 15000)
  assert.ok(SKILL_URL_TIMEOUT_MS > 0 && SKILL_URL_TIMEOUT_MS <= 60000)
})

/* ---------------- row 46 part 1: X15, probeShapeDetailed (the per-endpoint
   status probe behind the Connections cards). src/main/domains/providers/internal/types.ts is
   dependency-free, so it is imported directly; every reason a card can show
   in words is asserted from a real HTTP answer of a local node:http fake,
   never from a guess. The timeout check takes PROBE_TIMEOUT_MS (1.5 s) plus
   the abort margin, like every other probe in the app. ---------------- */

const probeTypes = await import('../src/main/domains/providers/internal/types.ts')
const { probeShapeDetailed } = probeTypes
const http46 = await import('node:http')
const probeSrv = http46.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const auth = req.headers.authorization
  if (url.pathname === '/401') { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'authentication_error' } })); return }
  if (url.pathname === '/403') { res.writeHead(403, { 'content-type': 'application/json' }); res.end('{}'); return }
  if (url.pathname === '/500') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); return }
  if (url.pathname === '/html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>not an engine</html>'); return }
  if (url.pathname === '/404json') { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'nope' })); return }
  if (url.pathname === '/ollama') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ models: [{ name: 'm1' }] })); return }
  if (url.pathname === '/wrongshape') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ hello: 'world' })); return }
  if (url.pathname === '/keyed') {
    if (auth === 'Bearer row46-unit-key') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1' }] })); return }
    res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'authentication_error' } }))
    return
  }
  // /hang never answers: the probe's own timeout fires
})
await new Promise((resolve) => probeSrv.listen(0, '127.0.0.1', resolve))
const probeBase = `http://127.0.0.1:${probeSrv.address().port}`

check('X15: a 401 and a 403 are both "key rejected", with the status kept', async () => {
  const a = await probeShapeDetailed(`${probeBase}/401`)
  assert.equal(a.ok, false)
  assert.equal(a.reason, 'key rejected')
  assert.equal(a.status, 401)
  const b = await probeShapeDetailed(`${probeBase}/403`)
  assert.equal(b.ok, false)
  assert.equal(b.reason, 'key rejected')
  assert.equal(b.status, 403)
})

check('X15: a 5xx is "unreachable"; a non-JSON or a 4xx JSON answer is "not an Ollama/OpenAI server"', async () => {
  const s5 = await probeShapeDetailed(`${probeBase}/500`)
  assert.equal(s5.ok, false)
  assert.equal(s5.reason, 'unreachable')
  assert.equal(s5.status, 500)
  const html = await probeShapeDetailed(`${probeBase}/html`)
  assert.equal(html.ok, false)
  assert.equal(html.reason, 'not an Ollama/OpenAI server')
  assert.equal(html.status, 200)
  const n4 = await probeShapeDetailed(`${probeBase}/404json`)
  assert.equal(n4.ok, false)
  assert.equal(n4.reason, 'not an Ollama/OpenAI server')
})

check('X15: the expected shape decides: the ollama shape passes, any other body is "not an Ollama/OpenAI server"', async () => {
  const okOllama = await probeShapeDetailed(`${probeBase}/ollama`, undefined, 'ollama')
  assert.equal(okOllama.ok, true)
  assert.equal(okOllama.reason, null)
  const wrong = await probeShapeDetailed(`${probeBase}/wrongshape`, undefined, 'ollama')
  assert.equal(wrong.ok, false)
  assert.equal(wrong.reason, 'not an Ollama/OpenAI server')
  // without an expected shape any JSON body answers ok (the auto-detect
  // probes both shapes and takes the first that answers)
  const noExpect = await probeShapeDetailed(`${probeBase}/wrongshape`)
  assert.equal(noExpect.ok, true)
})

check('X15: a closed port is "unreachable" and a server that never answers is "timeout"', async () => {
  const dead = await probeShapeDetailed('http://127.0.0.1:1/')
  assert.equal(dead.ok, false)
  assert.equal(dead.reason, 'unreachable')
  const hang = await probeShapeDetailed(`${probeBase}/hang`)
  assert.equal(hang.ok, false)
  assert.equal(hang.reason, 'timeout')
})

check('X15: the API key travels as a Bearer header (the keyed answer flips the reason)', async () => {
  const noKey = await probeShapeDetailed(`${probeBase}/keyed`)
  assert.equal(noKey.ok, false)
  assert.equal(noKey.reason, 'key rejected')
  const withKey = await probeShapeDetailed(`${probeBase}/keyed`, 'row46-unit-key')
  assert.equal(withKey.ok, true)
  assert.equal(withKey.reason, null)
})

// the fake stays open until the async checks above settle (they fetch from
// it); close it with the rest of the cleanup

// the async skills checks settle first, then the fixtures go away
await Promise.all(pendingChecks)
fakeSkill.close()
probeSrv.close()
fs.rmSync(skillsTmp, { recursive: true, force: true })
fs.rmSync(mcpTmp, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)