#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Unit tests for row 06 (fetch-url): the fetch_url tool through executeTool,
 * exactly as the loop calls it, plus the pure cleanHtmlToText helper. tools.ts
 * pulls in files.ts, which imports electron at module level, so 'electron' is
 * mapped to a stub (the pattern of scripts/test-shell-edit.mjs).
 *
 * Every network check runs against a tiny node:http server bound to port 0 on
 * this machine; no check touches the internet and the owner's real purr
 * profile is never touched. Every check has a positive control where an empty
 * pass would be possible. Zero external dependencies.
 * Run: node scripts/test-fetch-url.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'

const scriptDir = fileURLToPath(new URL('.', import.meta.url))

/* electron stub: only for the tools.ts -> files.ts module-level import
   (dialog / BrowserWindow); the tests never call them. */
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

const tools = await import('../src/main/domains/agent-runtime/internal/tools.ts')
const { executeTool, fetchUrlTool, cleanHtmlToText, FETCH_URL_TIMEOUT_MS, FETCH_URL_MAX_BYTES, FETCH_URL_MAX_REDIRECTS } = tools
const { TRUNCATION_MARKER } = await import('../src/shared/truncate.ts')
const { systemPrompt } = await import('../src/main/domains/agent-runtime/internal/prompts.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

const ctxFor = (extra = {}) => ({ workFolder: null, attachedFiles: [], ...extra })
const call = (name, args) => ({ id: 'c-' + name, name, args })

/* ---------------- the tiny fixture server ---------------- */

/* Routes (all on 127.0.0.1, ephemeral port):
   /page      text/html with script/style/noscript/svg blocks, p/li/tr/br,
              the five basic entities
   /plain     text/plain, small body
   /big       text/plain, 40000 'x' bytes (over the 32768 cap)
   /euro      text/plain, 20000 three-byte euro signs (60000 bytes; the cap
              splits one character mid-sequence)
   /ok1../ok3 three-hop chain ending at /ok-final
   /r1../r4   four-redirect chain ending at /r-end (over the cap)
   /rel       Location: rel-target (a RELATIVE Location)
   /noloc     302 without a Location header
   /bad-hop   302 to ftp://example.com/x (a non-http(s) hop)
   /missing   404
   /boom      500
   /hang      never responds (the timeout path) */
const HTML_PAGE = [
  '<html><head>',
  '<style>.a{color:red} STYLE-SECRET-1</style>',
  "<script>var s = 'SCRIPT-SECRET-2';</script>",
  '<noscript>NOSCRIPT-SECRET-3</noscript>',
  '<svg><text>SVG-SECRET-4</text></svg>',
  '</head><body>',
  '<p>Hello <b>world</b>&amp;friends</p>',
  '<p>Line &lt;two&gt; &quot;quoted&quot; &#39;single&#39;</p>',
  '<p>Escaped &amp;lt; once</p>',
  '<ul><li>alpha</li><li>beta</li></ul>',
  'after<br>break',
  '<table><tr><td>cell-a</td><td>cell-b</td></tr></table>',
  '<img src="x.png">',
  '</body></html>',
].join('\n')

const hits = new Map() // path -> request count
let lastHeaders = {} // headers of the most recent recorded request
const server = http.createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0]
  hits.set(path, (hits.get(path) ?? 0) + 1)
  if (path === '/plain' || path === '/page') lastHeaders = req.headers
  const send = (status, headers, body) => {
    res.writeHead(status, headers)
    res.end(body)
  }
  const redirect = (location) => {
    const headers = location === null ? {} : { Location: location }
    res.writeHead(302, headers)
    res.end()
  }
  switch (path) {
    case '/page': return send(200, { 'Content-Type': 'text/html; charset=utf-8' }, HTML_PAGE)
    case '/plain': return send(200, { 'Content-Type': 'text/plain' }, 'plain body ok')
    case '/big': return send(200, { 'Content-Type': 'text/plain' }, 'x'.repeat(FETCH_URL_MAX_BYTES + 7232))
    case '/euro': return send(200, { 'Content-Type': 'text/plain' }, '\u20ac'.repeat(20000))
    case '/ok1': return redirect('/ok2')
    case '/ok2': return redirect('/ok3')
    case '/ok3': return redirect('/ok-final')
    case '/ok-final': return send(200, { 'Content-Type': 'text/plain' }, 'three hops done')
    case '/r1': return redirect('/r2')
    case '/r2': return redirect('/r3')
    case '/r3': return redirect('/r4')
    case '/r4': return redirect('/r-end')
    case '/r-end': return send(200, { 'Content-Type': 'text/plain' }, 'never reached')
    case '/rel': return redirect('rel-target') // RELATIVE Location
    case '/rel-target': return send(200, { 'Content-Type': 'text/plain' }, 'relative hop ok')
    case '/noloc': return redirect(null)
    case '/bad-hop': return redirect('ftp://example.com/x')
    case '/missing': return send(404, { 'Content-Type': 'text/plain' }, 'nope')
    case '/boom': return send(500, { 'Content-Type': 'text/plain' }, 'kaboom')
    case '/hang': return undefined // never respond; the client's deadline ends it
    default: return send(404, { 'Content-Type': 'text/plain' }, 'default 404')
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

/* ================= the pure helper ================= */

await check('FU2: cleanHtmlToText strips the four blocks WITH their content and keeps the visible text', () => {
  const out = cleanHtmlToText(HTML_PAGE)
  // the four content blocks are gone, content included
  for (const secret of ['SCRIPT-SECRET-2', 'STYLE-SECRET-1', 'NOSCRIPT-SECRET-3', 'SVG-SECRET-4']) {
    assert.ok(!out.includes(secret), `${secret} survived the cleaning`)
  }
  // the visible text survives
  assert.ok(out.includes('Hello world&friends'), out)
  assert.ok(out.includes('alpha') && out.includes('beta'), out)
  assert.ok(out.includes('cell-a') && out.includes('cell-b'), out)
  // positive control: the SAME helper keeps text that a broken stripper would
  // drop, and the input really contains the secrets (the check above is not
  // vacuous because the input has them)
  assert.ok(HTML_PAGE.includes('SCRIPT-SECRET-2'))
  assert.equal(cleanHtmlToText('<p>keep me</p>'), 'keep me')
})

await check('FU2b: cleanHtmlToText turns br/p/li/tr into newlines and strips the remaining tags', () => {
  assert.equal(cleanHtmlToText('a<br>b'), 'a\nb')
  assert.equal(cleanHtmlToText('a<br/>b'), 'a\nb')
  assert.equal(cleanHtmlToText('<p>a</p><p>b</p>'), 'a\n\nb')
  // list items: </li> AND the next <li> each emit a newline, so adjacent items
  // keep exactly one blank line (the collapse rule fires at three or more)
  assert.equal(cleanHtmlToText('<ul><li>a</li><li>b</li></ul>'), 'a\n\nb')
  // tr splits ROWS; td cells stay inline inside their row (the row lists
  // br/p/li/tr only), so two cells of one row concatenate
  assert.equal(cleanHtmlToText('<table><tr><td>a</td><td>b</td></tr></table>'), 'ab')
  // two rows: </tr> AND the next <tr> each emit a newline, like list items
  assert.equal(cleanHtmlToText('<table><tr><td>a</td></tr><tr><td>b</td></tr></table>'), 'a\n\nb')
  // an attribute-carrying tag is stripped too, its content kept
  assert.equal(cleanHtmlToText('<div class="x">kept</div>'), 'kept')
})

await check('FU2e: cleanHtmlToText drops HTML comments whole, even with a > inside (review-1 S3)', () => {
  assert.equal(cleanHtmlToText('<p>a</p><!-- x > y --><p>b</p>'), 'a\n\nb')
  assert.equal(cleanHtmlToText('keep<!-- unterminated > tail'), 'keep')
  // positive control: text around a comment survives
  assert.equal(cleanHtmlToText('a<!-- c -->b'), 'a b')
})

await check('FU2c: cleanHtmlToText decodes the five basic entities once, &amp; last', () => {
  assert.equal(cleanHtmlToText('&lt;a&gt; &quot;q&quot; &#39;s&#39;'), '<a> "q" \'s\'')
  assert.equal(cleanHtmlToText('Tom &amp; Jerry'), 'Tom & Jerry')
  // single decode: "&amp;lt;" must become "&lt;", never "<" (a double decode
  // would inject markup the source escaped)
  assert.equal(cleanHtmlToText('&amp;lt;'), '&lt;')
  assert.equal(cleanHtmlToText('&amp;amp;'), '&amp;')
})

await check('FU2d: cleanHtmlToText collapses blank runs and trims', () => {
  assert.equal(cleanHtmlToText('a\n\n\n\nb'), 'a\n\nb')
  assert.equal(cleanHtmlToText('  \n a \n \n b \n '), 'a\n\nb')
  assert.equal(cleanHtmlToText('<p>a</p>\n\n\n<p>b</p>'), 'a\n\nb')
})

/* ================= the constants and the wiring ================= */

await check('FU1: the constants are exactly 15000 ms, 32768 bytes and 3 redirect hops', () => {
  assert.equal(FETCH_URL_TIMEOUT_MS, 15_000)
  assert.equal(FETCH_URL_MAX_BYTES, 32_768)
  assert.equal(FETCH_URL_MAX_REDIRECTS, 3)
  // positive control: the deadline stays under the loop's 30 s race
  assert.ok(FETCH_URL_TIMEOUT_MS < 30_000)
})

await check('FU3 (row 48): the one prompt carries the fetch_url schema with the network-narrowing sentence (row 06; row 11 §5.3.2; row 63)', () => {
  // row 48 part 1: there is no mode any more - systemPrompt(ctx) is the one
  // prompt of every run (the old per-mode loop is gone with MODE_TOOLS)
  const ctx = { workFolder: null, attachedFiles: [] }
  const p = systemPrompt(ctx)
  assert.ok(p.includes('- {"tool": "fetch_url"'), 'the prompt lost the fetch_url schema line')
  // row 11 (§5.3.2): the old row-06 sentence 'fetch_url may contact the
  // given URL; no other tool does.' was REPLACED by the one naming both
  // network tools; row 63 widened the SAME sentence to the three research
  // helpers (the check moves to the new sentence, it is not weakened)
  assert.ok(p.includes('fetch_url, web_search, wikipedia_lookup, github_search and stackoverflow_search may contact the network; no other tool does. Never put file contents, personal data or secrets in a search query.'), 'the prompt lost the narrowing sentence')
  assert.ok(!p.includes('fetch_url may contact the given URL'), 'the prompt still carries the old row-06 sentence')
  assert.ok(!p.includes('fetch_url and web_search may contact the network'), 'the prompt still carries the old two-tool sentence')
  // positive control: the same includes() finds another tool's schema line in
  // the same prompt, so the check is not passing on an empty prompt
  assert.ok(p.includes('- {"tool": "list_files"'), 'the schema lines are missing entirely')
  // positive control: the very same search finds the network line when it is
  // there, and fails on a copy the line was removed from
  assert.ok(p.includes('may contact the network; no other tool does'), 'the network-line search cannot find it')
  assert.ok(!p.replace('may contact the network; no other tool does', '').includes('may contact the network; no other tool does'), 'the network-line search cannot fail')
})

await check('FU4: loop.ts passes settings.fetchUrls into the ContainmentContext (row 06)', () => {
  const loopSrc = readFileSync(new URL('../src/main/domains/agent-runtime/internal/loop.ts', import.meta.url), 'utf8')
  assert.match(loopSrc, /fetchUrls: settings\.fetchUrls/, 'loop.ts does not pass settings.fetchUrls into ctx')
  // positive control: the same regex rejects a wrong field name
  assert.ok(!/fetchUrls: settings\.confirmDestructive/.test(loopSrc))
})

/* ================= the Settings gate ================= */

await check('FU5: fetchUrls false is refused with the exact observation and NOTHING hits the network', async () => {
  const before = hits.get('/plain') ?? 0
  const r = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor({ fetchUrls: false }))
  assert.equal(r.ok, false)
  assert.equal(r.observation, 'TOOL ERROR: fetch_url is disabled in Settings')
  assert.equal(hits.get('/plain') ?? 0, before, 'the disabled call still reached the network')
  // positive control: the very same URL WITH the toggle on (or absent) is
  // fetched, so the refusal above is the gate, not a dead route
  const on = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor({ fetchUrls: true }))
  assert.equal(on.ok, true, on.observation)
  assert.equal(hits.get('/plain'), before + 1)
  const absent = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor())
  assert.equal(absent.ok, true, `absent fetchUrls must default to enabled: ${absent.observation}`)
})

/* ================= URL validation ================= */

await check('FU6: non-http(s) and malformed URLs are error observations, never throws', async () => {
  const ftp = await executeTool(call('fetch_url', { url: 'ftp://example.com/x' }), ctxFor())
  assert.equal(ftp.ok, false)
  assert.ok(ftp.observation.includes('only supports http and https'), ftp.observation)
  const bad = await executeTool(call('fetch_url', { url: 'not a url' }), ctxFor())
  assert.equal(bad.ok, false)
  assert.ok(bad.observation.includes('invalid URL'), bad.observation)
  const empty = await executeTool(call('fetch_url', { url: '   ' }), ctxFor())
  assert.equal(empty.ok, false)
  assert.ok(empty.observation.includes('Missing or invalid argument'), empty.observation)
  const missing = await executeTool(call('fetch_url', {}), ctxFor())
  assert.equal(missing.ok, false)
  // positive control: http and https both pass validation (the localhost
  // server answers http; https to it fails at the TLS layer, which is still
  // an observation, not a validation refusal)
  const ok = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor())
  assert.ok(ok.observation.includes('plain body ok'), ok.observation)
  const https = await executeTool(call('fetch_url', { url: `https://127.0.0.1:${server.address().port}/plain` }), ctxFor())
  assert.ok(!https.observation.includes('only supports http and https'), 'https was refused at validation')
})

/* ================= the happy path ================= */

await check('FU7: an HTML page comes back cleaned, with final URL + content type + text as the observation', async () => {
  const r = await executeTool(call('fetch_url', { url: `${base}/page` }), ctxFor())
  assert.equal(r.ok, true, r.observation)
  // observation = final URL + content type + text (plan 2.2)
  assert.ok(r.observation.startsWith(`Fetched ${base}/page (text/html; charset=utf-8):`), r.observation.slice(0, 120))
  assert.ok(r.observation.includes('Hello world&friends'), r.observation)
  assert.ok(!r.observation.includes('SCRIPT-SECRET-2'), 'script content leaked into the observation')
  assert.ok(!r.observation.includes('<script'), 'a tag leaked into the observation')
  // positive control: a non-html body is returned RAW, its markup untouched
  const raw = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor())
  assert.ok(raw.observation.includes('(text/plain)'), raw.observation)
  assert.ok(raw.observation.includes('plain body ok'), raw.observation)
})

await check('FU7b: no cookies and no credentials are attached to the request', async () => {
  const r = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor())
  assert.equal(r.ok, true, r.observation)
  assert.ok(!('cookie' in lastHeaders), `a cookie header was sent: ${lastHeaders['cookie']}`)
  assert.ok(!('authorization' in lastHeaders), 'an authorization header was sent')
  // positive control: the recording works at all - the request really carried
  // the headers node's fetch sends (host), so the two assertions above are
  // not passing on an empty object
  assert.ok('host' in lastHeaders, 'the header recording is broken')
})

/* ================= the byte cap ================= */

await check('FU8: the body is cut at 32768 BYTES and the marker appears only when cut', async () => {
  const big = await executeTool(call('fetch_url', { url: `${base}/big` }), ctxFor())
  assert.equal(big.ok, true, big.observation)
  assert.ok(big.observation.includes(TRUNCATION_MARKER), 'the cut body lacks the marker')
  assert.ok(big.observation.includes('x'.repeat(FETCH_URL_MAX_BYTES)), 'the body was not kept up to the cap')
  assert.ok(!big.observation.includes('x'.repeat(FETCH_URL_MAX_BYTES + 1)), 'more than 32768 body bytes survived')
  // positive control: a body UNDER the cap carries no marker
  const small = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor())
  assert.ok(!small.observation.includes(TRUNCATION_MARKER), 'a small body got the marker anyway')
})

await check('FU9: a cut that splits a multi-byte character decodes non-fatally (U+FFFD, never a throw)', async () => {
  // 20000 euro signs = 60000 bytes; the 32768-byte cap lands inside the
  // 10923rd character (bytes 32766-32768), so exactly 10922 whole characters
  // plus one replacement character must survive
  const r = await executeTool(call('fetch_url', { url: `${base}/euro` }), ctxFor())
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('\u20ac'.repeat(10922)), 'the whole characters before the cut were lost')
  assert.ok(r.observation.includes('\uFFFD'), 'the split character did not decode to U+FFFD')
  assert.ok(r.observation.includes(TRUNCATION_MARKER), 'the cut body lacks the marker')
  // positive control: the same count WITHOUT a cut stays exact
  const whole = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor())
  assert.ok(!whole.observation.includes('\uFFFD'), 'a whole body produced a replacement character')
})

/* ================= redirects ================= */

await check('FU10: exactly three redirect hops are followed by hand to the final URL', async () => {
  const r = await executeTool(call('fetch_url', { url: `${base}/ok1` }), ctxFor())
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes(`${base}/ok-final`), `the final URL is missing: ${r.observation.slice(0, 120)}`)
  assert.ok(r.observation.includes('three hops done'), r.observation)
  // positive control: the chain really has three hops (the first URL is a 302)
  const first = await fetch(`${base}/ok1`, { redirect: 'manual' })
  assert.equal(first.status, 302)
})

await check('FU11: a FOURTH redirect is an error observation naming the redirect limit', async () => {
  const r = await executeTool(call('fetch_url', { url: `${base}/r1` }), ctxFor())
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('more than 3 redirects'), r.observation)
  // positive control: the same chain one hop shorter succeeds (FU10 above),
  // so the refusal is the hop cap, not a broken route
  const ok = await executeTool(call('fetch_url', { url: `${base}/ok1` }), ctxFor())
  assert.equal(ok.ok, true)
})

await check('FU12: a RELATIVE Location resolves against the current URL', async () => {
  const r = await executeTool(call('fetch_url', { url: `${base}/rel` }), ctxFor())
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes(`${base}/rel-target`), `the relative hop was not resolved: ${r.observation.slice(0, 120)}`)
  assert.ok(r.observation.includes('relative hop ok'), r.observation)
})

await check('FU13: a 3xx WITHOUT a Location header is an error observation', async () => {
  const r = await executeTool(call('fetch_url', { url: `${base}/noloc` }), ctxFor())
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('no Location header'), r.observation)
  // positive control: the same route WITH a Location is followed (FU12)
})

await check('FU14: a redirect hop to a non-http(s) URL is refused', async () => {
  const r = await executeTool(call('fetch_url', { url: `${base}/bad-hop` }), ctxFor())
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('non-http(s)'), r.observation)
  // positive control: the very same ftp URL refused AT VALIDATION says so too,
  // so both gates really run
  const direct = await executeTool(call('fetch_url', { url: 'ftp://example.com/x' }), ctxFor())
  assert.ok(direct.observation.includes('only supports http and https'), direct.observation)
})

/* ================= non-2xx ================= */

await check('FU15: a non-2xx response is an error observation naming the status, never a throw', async () => {
  const nf = await executeTool(call('fetch_url', { url: `${base}/missing` }), ctxFor())
  assert.equal(nf.ok, false)
  assert.ok(nf.observation.includes('HTTP 404'), nf.observation)
  const se = await executeTool(call('fetch_url', { url: `${base}/boom` }), ctxFor())
  assert.equal(se.ok, false)
  assert.ok(se.observation.includes('HTTP 500'), se.observation)
  assert.ok(se.observation.startsWith('TOOL ERROR:'), se.observation)
  // positive control: a 2xx on the same server is fine
  const ok = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor())
  assert.equal(ok.ok, true)
})

/* ================= the timeout ================= */

await check('FU15b: a refused connection names its cause, not only "fetch failed" (review-1 S3)', async () => {
  // a port that was just free: listen on 0, read the port, close it
  const tmp = http.createServer()
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r))
  const deadPort = tmp.address().port
  await new Promise((r) => tmp.close(r))
  const res = await executeTool(call('fetch_url', { url: `http://127.0.0.1:${deadPort}/` }), ctxFor())
  assert.equal(res.ok, false)
  assert.match(res.observation, /could not reach the URL: .*\(ECONNREFUSED\)/)
  // positive control: the live fixture on the same host is reachable
  const ok = await executeTool(call('fetch_url', { url: `${base}/plain` }), ctxFor())
  assert.equal(ok.ok, true, ok.observation)
})

await check('FU16: the shared deadline turns a hanging server into a timeout observation (small timeoutMs)', async () => {
  // the loop always runs with the 15 s default; the parameter exists so this
  // check exercises the SAME code path in 300 ms instead of 15 s
  const t0 = Date.now()
  await assert.rejects(
    () => fetchUrlTool(ctxFor(), { url: `${base}/hang` }, 300),
    /fetch_url timed out after 0\.3s/,
  )
  assert.ok(Date.now() - t0 < 5_000, 'the timeout path did not end at the deadline')
  // positive control: the same helper on a live route succeeds with the same
  // small deadline, so the rejection above is the deadline, not a bad parameter
  const ok = await fetchUrlTool(ctxFor(), { url: `${base}/plain` }, 5_000)
  assert.equal(ok.ok, true, ok.observation)
})

await check('FU17: a START host that does not resolve is refused before any fetch (row 85 symmetry)', async () => {
  // the classifier seam: every host is 'unresolved', like a DNS failure.
  // The refusal must come from the start check, not from fetch failing.
  await assert.rejects(
    () => fetchUrlTool(ctxFor(), { url: 'http://unresolvable.invalid/' }, 5_000, { classify: async () => 'unresolved' }),
    /does not resolve/,
  )
  // positive control: the SAME URL shape with a 'public' classification
  // passes the start gate and reaches fetch (fails at DNS, not at the gate)
  await assert.rejects(
    () => fetchUrlTool(ctxFor(), { url: 'http://unresolvable.invalid/' }, 5_000, { classify: async () => 'public' }),
    /could not reach the URL/,
  )
})

server.close()
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('FETCH_URL_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_FETCH_URL_TESTS_PASSED')
process.exit(0)