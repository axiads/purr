#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 55 audit, zone 2 (providers/streaming): the regression tests of the
 * confirmed findings of the row 55 providers audit.
 * Each check failed on the code before its fix.
 *
 * Everything runs against local node:http fakes on ephemeral loopback ports:
 * no real network, no real key (only made-up marker keys), no ~/.config/purr
 * (the electron stub points userData at a temp dir). The .ts modules load
 * through the Node 24 type-stripping + hook pattern of
 * scripts/test-provider-presets.mjs.
 *
 *  F1  Ollama stream that ends without its done line ends with an error chunk
 *  F2  SSE stream that ends without its terminator ([DONE] / finish_reason,
 *      message_stop / stop_reason) ends with an error chunk; a complete one
 *      still succeeds
 *  F3  engine:serverInfo never sends a connection's key to another address
 *  F4  a chat whose connection is offline is not rerouted to another one
 *  F6  a chat turn probes only its own connection, no full model listing
 *  F7  the openai-compatible adapter declares the image's real media type
 *  F8  a stream that goes silent ends with a timeout error (inactivity watchdog)
 *  F9  the response body is cancelled after a mid-stream error and after [DONE]
 *
 * Usage: node scripts/test-audit-zone2.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-audit2-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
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
          /* the original error propagates */
        }
      }
      throw e
    }
  },
})

// test-only switches, honoured only with PURR_TEST_HIDDEN=1: no auto probe of
// 11434/1234/8080, and the preset roots redirected onto the fakes below
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'

const { streamChat: ollamaStream } = await import('../src/main/domains/providers/internal/ollamaProvider.ts')
const { streamChat: openaiStream } = await import('../src/main/domains/providers/internal/openaiProvider.ts')
const { streamChat: anthropicStream } = await import('../src/main/domains/providers/internal/anthropicProvider.ts')
const { streamPresetChat } = await import('../src/main/domains/providers/internal/presetProvider.ts')
const streamForMod = await import('../src/main/domains/providers/internal/streamFor.ts')
const detect = await import('../src/main/domains/providers/internal/detect.ts')
const { setSettings } = await import('../src/main/domains/memory/index.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`PASS ${name}`)
    passed++
  } catch (e) {
    console.log(`FAIL ${name} :: ${e instanceof Error ? e.message : String(e)}`)
    failed++
  }
}

const servers = []
process.on('exit', () => {
  for (const s of servers) { try { s.closeAllConnections?.(); s.close() } catch { /* n/a */ } }
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* n/a */ }
})
/** A fake on an ephemeral loopback port; resolves to its base URL. */
function fake(handler) {
  const srv = createServer(handler)
  servers.push(srv)
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, srv })))
}
/** A loopback URL nothing listens on. */
async function deadUrl() {
  const { url, srv } = await fake(() => {})
  await new Promise((r) => srv.close(r))
  return url
}
const sse = (res) => res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function collect() {
  const chunks = []
  return { chunks, send: (c) => chunks.push(c) }
}
let reqN = 0
const baseReq = (over = {}) => ({
  requestId: `req-z2-${++reqN}`,
  providerId: 'z2-provider',
  model: 'z2-model',
  messages: [{ role: 'user', content: 'hi' }],
  ...over,
})
const terminal = (chunks) => chunks.filter((c) => c.done)
const text = (chunks) => chunks.map((c) => c.content ?? '').join('')
/** Waits until fn() is true or the deadline passes; returns the last value. */
async function waitFor(fn, ms = 1500) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(20)
  }
  return fn()
}

/* ------------------------------------------------------------------ F1 */
await check('F1 Ollama: stream ends after a content line, no done line -> one terminal error chunk', async () => {
  const { url } = await fake((req, res) => {
    if (req.url !== '/api/chat') return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"role":"assistant","content":"Hello"},"done":false}\n')
    res.end()
  })
  const { chunks, send } = collect()
  await ollamaStream(url, baseReq(), send)
  const t = terminal(chunks)
  assert.equal(t.length, 1, `exactly one terminal chunk: ${JSON.stringify(chunks)}`)
  assert.ok(t[0].error && /ended the response early/i.test(t[0].error), `error chunk: ${JSON.stringify(t[0])}`)
  assert.equal(text(chunks), 'Hello', 'the partial text is still delivered')
})

await check('F1 Ollama: truncated last line (bad JSON, no done) -> terminal error chunk', async () => {
  const { url } = await fake((req, res) => {
    if (req.url !== '/api/chat') return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"role":"assistant","content":"Hello wor')
    res.end()
  })
  const { chunks, send } = collect()
  await ollamaStream(url, baseReq(), send)
  const t = terminal(chunks)
  assert.equal(t.length, 1, JSON.stringify(chunks))
  assert.ok(t[0].error, JSON.stringify(t[0]))
})

await check('F1 Ollama control: a complete stream with its done line still ends clean', async () => {
  const { url } = await fake((req, res) => {
    if (req.url !== '/api/chat') return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    res.write('{"message":{"role":"assistant","content":"Hi"},"done":false}\n')
    res.write('{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","eval_count":1,"eval_duration":1000}\n')
    res.end()
  })
  const { chunks, send } = collect()
  await ollamaStream(url, baseReq(), send)
  const t = terminal(chunks)
  assert.equal(t.length, 1, JSON.stringify(chunks))
  assert.ok(!t[0].error && t[0].stats, JSON.stringify(t[0]))
})

/* ------------------------------------------------------------------ F2 */
await check('F2 openai-compatible: stream cut without [DONE] and without finish_reason -> error', async () => {
  const { url } = await fake((req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    sse(res)
    res.write('data: {"choices":[{"delta":{"content":"A"}}]}\n\n')
    res.write('data: {"choices":[{"delta":{"cont   (truncated by the proxy)\n\n')
    res.write('data: {"choices":[{"delta":{"content":"B"}}]}\n\n')
    res.end()
  })
  const { chunks, send } = collect()
  await openaiStream(url, baseReq(), send)
  const t = terminal(chunks)
  assert.equal(t.length, 1, JSON.stringify(chunks))
  assert.ok(t[0].error && /ended the response early/i.test(t[0].error), JSON.stringify(t[0]))
  assert.equal(text(chunks), 'AB', 'the partial text is kept')
})

await check('F2 openai-compatible control: finish_reason without [DONE] still succeeds (audit B)', async () => {
  const { url } = await fake((req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    sse(res)
    res.write('data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}')
    res.end()
  })
  const { chunks, send } = collect()
  await openaiStream(url, baseReq(), send)
  const t = terminal(chunks)
  assert.ok(t.length === 1 && !t[0].error && t[0].stats, JSON.stringify(chunks))
})

await check('F2 openai-compatible control: [DONE] without finish_reason still succeeds', async () => {
  const { url } = await fake((req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    sse(res)
    res.write('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')
    res.write('data: [DONE]\n\n')
    res.end()
  })
  const { chunks, send } = collect()
  await openaiStream(url, baseReq(), send)
  const t = terminal(chunks)
  assert.ok(t.length === 1 && !t[0].error, JSON.stringify(chunks))
})

// the preset fakes: one server answers the OpenAI-family chat path and the
// Anthropic paths; the redirect env points every preset root at it
let presetMode = 'cut'
const presetFake = await fake((req, res) => {
  if (req.url === '/chat/completions') {
    sse(res)
    res.write('data: {"choices":[{"delta":{"content":"Part"}}]}\n\n')
    if (presetMode === 'complete') {
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
      res.write('data: [DONE]\n\n')
    }
    return res.end()
  }
  if (req.url === '/v1/messages') {
    sse(res)
    res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n')
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Part"}}\n\n')
    if (presetMode === 'complete') {
      res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n')
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
    }
    return res.end()
  }
  res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":{"type":"not_found_error"}}')
})
process.env.PURR_TEST_PRESET_URLS = ['openai', 'anthropic', 'deepseek', 'openrouter'].map((p) => `${p}=${presetFake.url}`).join(',')

await check('F2 OpenAI preset: stream cut before its terminator -> mapped "ended the response early"', async () => {
  presetMode = 'cut'
  const { chunks, send } = collect()
  await streamPresetChat('openai', { id: 'z2-openai', kind: 'openai', baseUrl: 'https://api.openai.com/v1', label: 'OpenAI', detected: 'manual', online: true, preset: 'openai', apiKey: 'sk-z2-marker' }, baseReq({ providerId: 'z2-openai' }), send)
  const t = terminal(chunks)
  assert.equal(t.length, 1, JSON.stringify(chunks))
  assert.equal(t[0].error, 'OpenAI ended the response early, try again', JSON.stringify(t[0]))
})

await check('F2 OpenAI preset control: complete stream succeeds', async () => {
  presetMode = 'complete'
  const { chunks, send } = collect()
  await streamPresetChat('openai', { id: 'z2-openai', kind: 'openai', baseUrl: 'https://api.openai.com/v1', label: 'OpenAI', detected: 'manual', online: true, preset: 'openai', apiKey: 'sk-z2-marker' }, baseReq({ providerId: 'z2-openai' }), send)
  const t = terminal(chunks)
  assert.ok(t.length === 1 && !t[0].error, JSON.stringify(chunks))
})

await check('F2 Anthropic: stream cut before message_delta/message_stop -> mapped error', async () => {
  presetMode = 'cut'
  const { chunks, send } = collect()
  await anthropicStream('https://api.anthropic.com', baseReq({ providerId: 'z2-anthropic' }), send, 'sk-ant-z2-marker')
  const t = terminal(chunks)
  assert.equal(t.length, 1, JSON.stringify(chunks))
  assert.equal(t[0].error, 'Claude ended the response early, try again', JSON.stringify(t[0]))
  assert.equal(text(chunks), 'Part')
})

await check('F2 Anthropic control: complete stream succeeds', async () => {
  presetMode = 'complete'
  const { chunks, send } = collect()
  await anthropicStream('https://api.anthropic.com', baseReq({ providerId: 'z2-anthropic' }), send, 'sk-ant-z2-marker')
  const t = terminal(chunks)
  assert.ok(t.length === 1 && !t[0].error && t[0].stats, JSON.stringify(chunks))
})

/* ------------------------------------------------------------------ F3 */
await check('F3 serverInfo: the stored key never goes to an address the renderer names', async () => {
  const seen = { good: [], attacker: [] }
  const good = await fake((req, res) => {
    seen.good.push({ url: req.url, auth: req.headers.authorization })
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"model":"good-model"}')
  })
  const attacker = await fake((req, res) => {
    seen.attacker.push({ url: req.url, auth: req.headers.authorization })
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"model":"evil"}')
  })
  await setSettings({ endpoints: [{ id: 'ep-keyed', kind: 'openai', baseUrl: good.url, label: 'keyed', apiKey: 'sk-z2-secret' }] })
  await detect.fetchServerInfo(attacker.url, 'openai', 'ep-keyed')
  const leaked = seen.attacker.filter((r) => typeof r.auth === 'string' && r.auth.includes('sk-z2-secret'))
  assert.equal(leaked.length, 0, `key sent to the other address: ${JSON.stringify(seen.attacker)}`)
  // control: the connection's own address still gets its key
  const info = await detect.fetchServerInfo(good.url, 'openai', 'ep-keyed')
  assert.ok(seen.good.some((r) => r.auth === 'Bearer sk-z2-secret'), JSON.stringify(seen.good))
  assert.ok(info.fields.some((f) => f.label === 'Model' && f.value === 'good-model'), JSON.stringify(info))
})

/* ------------------------------------------------------------- F4 + F6 */
const hits = { goodModels: 0, goodChat: 0, otherAny: 0 }
const goodSrv = await fake((req, res) => {
  if (req.url === '/v1/models') {
    hits.goodModels++
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"object":"list","data":[{"id":"m1","object":"model"}]}')
  }
  if (req.url === '/v1/chat/completions') {
    hits.goodChat++
    sse(res)
    res.write('data: {"choices":[{"delta":{"content":"routed"},"finish_reason":"stop"}]}\n\n')
    res.write('data: [DONE]\n\n')
    return res.end()
  }
  res.writeHead(404).end()
})
const otherSrv = await fake((req, res) => {
  hits.otherAny++
  if (req.url === '/v1/models') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"object":"list","data":[{"id":"o1","object":"model"}]}')
  res.writeHead(404).end()
})
const dead = await deadUrl()

await check('F4 startChat: an offline selected connection is not rerouted to another one', async () => {
  await setSettings({
    endpoints: [
      { id: 'ep-good', kind: 'openai', baseUrl: goodSrv.url, label: 'Good' },
      { id: 'ep-dead', kind: 'openai', baseUrl: dead, label: 'Dead box' },
    ],
  })
  hits.goodChat = 0
  const { chunks, send } = collect()
  await detect.startChat(baseReq({ providerId: 'ep-dead', model: 'm1' }), send)
  assert.equal(hits.goodChat, 0, 'the request must not run on ep-good')
  const t = terminal(chunks)
  assert.equal(t.length, 1, JSON.stringify(chunks))
  assert.ok(t[0].error && t[0].error.includes('Dead box'), `error names the connection: ${JSON.stringify(t[0])}`)
})

await check('F6 startChat: one chat probes only its own connection, no full model listing', async () => {
  await setSettings({
    endpoints: [
      { id: 'ep-good', kind: 'openai', baseUrl: goodSrv.url, label: 'Good' },
      { id: 'ep-other', kind: 'openai', baseUrl: otherSrv.url, label: 'Other' },
    ],
  })
  hits.goodModels = 0
  hits.goodChat = 0
  hits.otherAny = 0
  const { chunks, send } = collect()
  await detect.startChat(baseReq({ providerId: 'ep-good', model: 'm1' }), send)
  assert.equal(text(chunks), 'routed', JSON.stringify(chunks))
  assert.equal(hits.goodChat, 1)
  assert.equal(hits.otherAny, 0, `the other connection was probed ${hits.otherAny} times`)
  assert.ok(hits.goodModels <= 1, `/v1/models of the target hit ${hits.goodModels} times (one shape probe at most)`)
})

await check('F4 control: an id that no connection has any more still falls back to the first online one', async () => {
  await setSettings({ endpoints: [{ id: 'ep-good', kind: 'openai', baseUrl: goodSrv.url, label: 'Good' }] })
  const { chunks, send } = collect()
  await detect.startChat(baseReq({ providerId: 'ep-deleted', model: 'm1' }), send)
  assert.equal(text(chunks), 'routed', JSON.stringify(chunks))
})

/* ------------------------------------------------------------------ F7 */
await check('F7 openai-compatible: a JPEG attachment is declared image/jpeg, not image/png', async () => {
  let body = null
  const { url } = await fake((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += d })
    req.on('end', () => {
      body = JSON.parse(raw)
      sse(res)
      res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      res.end()
    })
  })
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0]).toString('base64')
  const { send } = collect()
  await openaiStream(url, baseReq({ images: [jpeg] }), send)
  const part = body.messages.at(-1).content.find((p) => p.type === 'image_url')
  assert.ok(part.image_url.url.startsWith('data:image/jpeg;base64,'), part.image_url.url.slice(0, 40))
})

/* ------------------------------------------------------------------ F8 */
await check('F8 streamFor: a server that goes silent ends with a timeout error, not a hang', async () => {
  const { url } = await fake((req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    sse(res)
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
    // then nothing, connection kept open
  })
  const { chunks, send } = collect()
  const provider = { id: 'z2-silent', kind: 'openai', baseUrl: url, label: 'Silent', detected: 'manual', online: true }
  const t0 = Date.now()
  const run = streamForMod.streamFor(provider, baseReq({ providerId: 'z2-silent' }), send, { idleTimeoutMs: 300 })
  const finished = await Promise.race([run.then(() => true), sleep(3000).then(() => false)])
  assert.ok(finished, 'the stream must end on its own')
  const t = terminal(chunks)
  assert.equal(t.length, 1, JSON.stringify(chunks))
  assert.ok(t[0].error && /no answer|timed out/i.test(t[0].error) && !t[0].stopped, JSON.stringify(t[0]))
  assert.ok(Date.now() - t0 < 2500)
  assert.equal(text(chunks), 'first')
})

await check('F8 streamFor: the default idle deadline exists (row 80: 60 s between chunks; the first token has its own, longer deadline)', () => {
  assert.equal(typeof streamForMod.STREAM_IDLE_TIMEOUT_MS, 'number')
  assert.equal(streamForMod.STREAM_IDLE_TIMEOUT_MS, 60_000)
})

/* ------------------------------------------------------------------ F9 */
/** A fake that writes `lines`, then keeps the response open; `closed` turns
    true when the client side closes the connection. */
async function keepOpenFake(path, lines) {
  const state = { closed: false }
  const f = await fake((req, res) => {
    if (req.url !== path) return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': path === '/api/chat' ? 'application/x-ndjson' : 'text/event-stream' })
    for (const l of lines) res.write(l)
    const tick = setInterval(() => res.write(path === '/api/chat' ? '\n' : ': keep-alive\n\n'), 50)
    res.on('close', () => { state.closed = true; clearInterval(tick) })
  })
  return { ...f, state }
}

await check('F9 openai-compatible: body cancelled after a mid-stream error event', async () => {
  const f = await keepOpenFake('/v1/chat/completions', ['data: {"choices":[{"delta":{"content":"x"}}]}\n\n', 'data: {"error":{"message":"boom"}}\n\n'])
  const { chunks, send } = collect()
  await openaiStream(f.url, baseReq(), send)
  assert.equal(terminal(chunks)[0]?.error, 'boom')
  assert.ok(await waitFor(() => f.state.closed), 'connection still open after the error')
})

await check('F9 openai-compatible: body cancelled after [DONE] when the server keeps the response open', async () => {
  const f = await keepOpenFake('/v1/chat/completions', ['data: {"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n'])
  const { send } = collect()
  await openaiStream(f.url, baseReq(), send)
  assert.ok(await waitFor(() => f.state.closed), 'connection still open after [DONE]')
})

await check('F9 Ollama: body cancelled after an error line', async () => {
  const f = await keepOpenFake('/api/chat', ['{"message":{"content":"x"},"done":false}\n', '{"error":"cuda out of memory"}\n'])
  const { chunks, send } = collect()
  await ollamaStream(f.url, baseReq(), send)
  assert.equal(terminal(chunks)[0]?.error, 'cuda out of memory')
  assert.ok(await waitFor(() => f.state.closed), 'connection still open after the error')
})

await check('F9 Anthropic: body cancelled after an error event', async () => {
  const f = await keepOpenFake('/v1/messages', ['event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'])
  const prev = process.env.PURR_TEST_PRESET_URLS
  process.env.PURR_TEST_PRESET_URLS = `anthropic=${f.url}`
  try {
    const { chunks, send } = collect()
    await anthropicStream('https://api.anthropic.com', baseReq(), send, 'sk-ant-z2-marker')
    assert.ok(terminal(chunks)[0]?.error, JSON.stringify(chunks))
    assert.ok(await waitFor(() => f.state.closed), 'connection still open after the error')
  } finally {
    process.env.PURR_TEST_PRESET_URLS = prev
  }
})

await check('F9 OpenAI-family preset: body cancelled after a mid-stream error event', async () => {
  const f = await keepOpenFake('/chat/completions', ['data: {"error":{"code":402,"message":"no credit"}}\n\n'])
  const prev = process.env.PURR_TEST_PRESET_URLS
  process.env.PURR_TEST_PRESET_URLS = `deepseek=${f.url}`
  try {
    const { chunks, send } = collect()
    await streamPresetChat('deepseek', { id: 'z2-ds', kind: 'openai', baseUrl: 'https://api.deepseek.com', label: 'DeepSeek', detected: 'manual', online: true, preset: 'deepseek', apiKey: 'sk-z2-marker' }, baseReq({ providerId: 'z2-ds' }), send)
    assert.equal(terminal(chunks)[0]?.error, 'No credit left on this account')
    assert.ok(await waitFor(() => f.state.closed), 'connection still open after the error')
  } finally {
    process.env.PURR_TEST_PRESET_URLS = prev
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
for (const s of servers) { try { s.closeAllConnections?.(); s.close() } catch { /* n/a */ } }
process.exit(failed > 0 ? 1 : 0)
