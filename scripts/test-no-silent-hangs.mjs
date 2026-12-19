#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 80 (no silent hangs). A run never sits frozen and never kills a slow
 * model that still works:
 *   - streamFor: the first-token deadline (loopback 10 min, remote 60 s) and
 *     the idle deadline between chunks (60 s) replace any wall-clock cap; a
 *     timed-out request is ABORTED (the fake sees its connection closed); a
 *     slow stream (time-scaled: one token every 40 ms with a 250 ms idle
 *     deadline, far longer in total than every deadline) completes; a
 *     prompt-progress chunk keeps the first-token clock alive; return_progress
 *     goes only to a loopback engine and the 400 fallback drops it.
 *   - the agent loop (electron stubbed, loopback fakes, short test deadlines
 *     through PURR_TEST_STREAM_TIMEOUTS under PURR_TEST_HIDDEN=1): a model
 *     that accepts and never answers is retried once, then the run ends with
 *     ONE plain message naming the engine (done.engine, Retry/Restart on the
 *     card); a model that recovers on the retry answers; a slow writer is
 *     never cut; a stall mid-stream ends with the idle message; Stop aborts
 *     the model request and a running tool at once; the phase events
 *     ('reading' with purr's prompt estimate, the engine's percent when it
 *     reports one, 'generating' with tokens and tok/s, 'retry').
 *   - the renderer side: the phase line words, the fold (an error-ended done
 *     shows its message once, not as the answer too), Stop/Esc/steer hint in
 *     the composer, notes as 'You: <note>' in the card, never 'steered:'.
 * Loopback fakes on ephemeral ports and temp dirs only; no real network, no
 * real engine, never ~/.config/purr. Run: node scripts/test-no-silent-hangs.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row80-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test', getLocale: () => 'en' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const shell = { openPath: async () => '' }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try { return nextResolve(specifier + '.ts', context) } catch { /* original error below */ }
      }
      throw e
    }
  },
})

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const src = (p) => readFileSync(join(root, p), 'utf8')

const runWait = await import('../src/shared/runWait.ts')
const streamForMod = await import('../src/main/domains/providers/internal/streamFor.ts')
const store = await import('../src/main/domains/memory/internal/store.ts')
const loop = await import('../src/main/domains/agent-runtime/internal/loop.ts')
const agentView = await import('../src/renderer/src/agentView.ts').catch(() => null)

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------- fakes ---------------- */

const sseHead = (res) => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
const dataLine = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const tok = (t) => dataLine({ choices: [{ index: 0, delta: { content: t } }] })
const finish = (res) => { res.write(dataLine({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })); res.end('data: [DONE]\n\n') }

/** A loopback model server. handler(req, res, body, n) serves POST
    /v1/chat/completions (n = 1-based request count); /v1/models answers one
    model; every chat connection records when the client closed it. */
async function fakeModel(handler) {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake', object: 'model' }] }))
        return
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const rec = { body: JSON.parse(body), closedByClient: false, ended: false }
        requests.push(rec)
        res.on('finish', () => { rec.ended = true })
        res.on('close', () => { if (!rec.ended) rec.closedByClient = true })
        handler(req, res, rec.body, requests.length)
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, requests, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections?.(); server.close() } }
}

function collect() {
  const chunks = []
  return { chunks, send: (c) => chunks.push(c) }
}
const provider = (url, id = 'p80') => ({ id, kind: 'openai', baseUrl: url, label: 'Fake engine', detected: 'manual', online: true })
const baseReq = (id) => ({ requestId: id, providerId: 'p80', model: 'fake', messages: [{ role: 'user', content: 'hi' }] })

/* ---------------- shared/runWait ---------------- */

await check('80 runWait: loopback vs remote decides the first-token deadline (no per-engine case)', () => {
  assert.equal(runWait.FIRST_BYTE_TIMEOUT_LOOPBACK_MS, 600_000)
  assert.equal(runWait.FIRST_BYTE_TIMEOUT_REMOTE_MS, 60_000)
  assert.equal(runWait.STREAM_IDLE_BETWEEN_CHUNKS_MS, 60_000)
  // 0.1.4: a local engine may stay silent while it parses a long tool call
  assert.equal(runWait.idleTimeoutFor('http://127.0.0.1:8080/v1'), 280_000)
  assert.equal(runWait.idleTimeoutFor('http://localhost:11434'), 280_000)
  assert.equal(runWait.idleTimeoutFor('https://api.deepseek.com'), 60_000)
  assert.ok(runWait.STREAM_IDLE_LOOPBACK_MS < 300_000, 'below undici bodyTimeout')
  for (const u of ['http://127.0.0.1:8080', 'http://localhost:11434', 'http://[::1]:1234', 'http://127.0.0.5:9']) {
    assert.equal(runWait.firstByteTimeoutFor(u), 600_000, u)
  }
  for (const u of ['https://api.openai.com', 'http://203.0.113.7:8081', 'https://openrouter.ai/api', 'nonsense', null]) {
    assert.equal(runWait.firstByteTimeoutFor(u), 60_000, String(u))
  }
})

await check('80 runWait: the phase line - reading with size and elapsed, the percent, the 30 s hint, writing with tok/s, tool', () => {
  const t0 = 1_000_000
  assert.equal(runWait.waitingLine({ phase: 'reading', since: t0, promptTokens: 7400, local: true }, t0 + 25_400), 'Reading your request (7,400 tokens)... 25 s')
  assert.equal(runWait.waitingLine({ phase: 'reading', since: t0, promptTokens: 7400, progress: 0.456, local: true }, t0 + 5_000), 'Reading your request (7,400 tokens)... 45%, 5 s')
  assert.match(runWait.waitingLine({ phase: 'reading', since: t0, local: true }, t0 + 34_000), /^Reading your request\.\.\. 34 s · Large prompts take a while on this machine\.$/)
  assert.match(runWait.waitingLine({ phase: 'reading', since: t0, local: false, model: 'gpt-x', engine: 'OpenAI' }, t0 + 31_000), /Still waiting for gpt-x on OpenAI\./)
  assert.equal(runWait.waitingLine({ phase: 'generating', since: t0, tokens: 450, tokPerSec: 11.04 }, t0 + 41_000), 'Writing... 41 s · 11 tok/s · 450 tok')
  assert.equal(runWait.waitingLine({ phase: 'tool', since: t0, label: 'Searching the web' }, t0 + 12_000), 'Searching the web... 12 s')
  assert.match(runWait.waitingLine({ phase: 'retry', since: t0 }, t0 + 1000), /^No answer yet, asking the model again\.\.\. 1 s$/)
  assert.equal(runWait.waitingLine({ phase: 'none', since: t0 }, t0), '')
  assert.equal(runWait.elapsedText(125_000), '2 min 5 s')
  assert.equal(runWait.toolWaitLabel('Searching the web...'), 'Searching the web')
})

/* ---------------- streamFor deadlines ---------------- */

await check('80 streamFor: a server that accepts and never answers ends with the first-token timeout, and the request is aborted (connection closed)', async () => {
  const fake = await fakeModel(() => { /* never answers */ })
  const { chunks, send } = collect()
  const t0 = Date.now()
  await streamForMod.streamFor(provider(fake.url), baseReq('r80-a'), send, { firstByteTimeoutMs: 300, idleTimeoutMs: 200 })
  const t = chunks.filter((c) => c.done)
  assert.equal(t.length, 1, JSON.stringify(chunks))
  assert.equal(t[0].timeout, 'first-byte')
  assert.match(t[0].error, /timed out: nothing came for 0\.3 s \(no first token\)/)
  assert.ok(Date.now() - t0 < 1500)
  await sleep(100)
  assert.equal(fake.requests[0].closedByClient, true, 'the abandoned request stayed open on the engine')
  fake.close()
})

await check('80 streamFor: a slow writer (time-scaled: 1 token / 40 ms for 2 s, idle deadline 250 ms) is never cut', async () => {
  const fake = await fakeModel((req, res) => {
    sseHead(res)
    let i = 0
    const iv = setInterval(() => {
      if (++i > 50) { clearInterval(iv); finish(res); return }
      res.write(tok('x'))
    }, 40)
    res.on('close', () => clearInterval(iv))
  })
  const { chunks, send } = collect()
  await streamForMod.streamFor(provider(fake.url), baseReq('r80-b'), send, { firstByteTimeoutMs: 250, idleTimeoutMs: 250 })
  const t = chunks.filter((c) => c.done)
  assert.equal(t.length, 1)
  assert.ok(!t[0].error && !t[0].timeout, JSON.stringify(t[0]))
  assert.equal(chunks.filter((c) => c.content).map((c) => c.content).join('').length, 50)
  fake.close()
})

await check('80 streamFor: silence mid-stream longer than the idle deadline ends with the idle message (partial text kept)', async () => {
  const fake = await fakeModel((req, res) => { sseHead(res); res.write(tok('partial')) })
  const { chunks, send } = collect()
  await streamForMod.streamFor(provider(fake.url), baseReq('r80-c'), send, { firstByteTimeoutMs: 1000, idleTimeoutMs: 200 })
  const t = chunks.filter((c) => c.done)
  assert.equal(t[0].timeout, 'idle')
  assert.match(t[0].error, /stopped sending for 0\.2 s in the middle of its answer/)
  assert.equal(chunks.filter((c) => c.content).map((c) => c.content).join(''), 'partial')
  await sleep(100)
  assert.equal(fake.requests[0].closedByClient, true)
  fake.close()
})

await check('80 streamFor: a long prefill (first token after 600 ms, deadline 1 s) is no timeout; keep-alive comments are not tokens', async () => {
  const fake = await fakeModel((req, res) => {
    sseHead(res)
    const ka = setInterval(() => res.write(': keep-alive\n\n'), 100)
    setTimeout(() => { clearInterval(ka); res.write(tok('hello')); finish(res) }, 600)
    res.on('close', () => clearInterval(ka))
  })
  const { chunks, send } = collect()
  await streamForMod.streamFor(provider(fake.url), baseReq('r80-d'), send, { firstByteTimeoutMs: 1000, idleTimeoutMs: 150 })
  const t = chunks.filter((c) => c.done)
  assert.ok(!t[0].error, JSON.stringify(t[0]))
  assert.equal(chunks.filter((c) => c.content).map((c) => c.content).join(''), 'hello')
  fake.close()
})

await check('tok/s display: one rounding rule everywhere (whole at 10 and above, one decimal below)', async () => {
  const st = await import('../src/shared/speedText.ts')
  assert.equal(st.formatTokSpeed(11.04), '11')
  assert.equal(st.formatTokSpeed(41.6), '42')
  assert.equal(st.formatTokSpeed(9.96), '10')
  assert.equal(st.formatTokSpeed(3.44), '3.4')
  assert.equal(st.formatTokSpeed(0), '0')
})

await check('openaiProvider: tok/s is the DECODE speed - a long prefill does not drag the figure down (the prompt reading is not generation)', async () => {
    const fake = await fakeModel((req, res) => {
      sseHead(res)
      // 1.2 s of nothing (the server reads the prompt), then 10 tokens at once
      setTimeout(() => {
        for (let i = 0; i < 10; i++) res.write(tok('word '))
        finish(res)
      }, 1200)
    })
    const { chunks, send } = collect()
    await streamForMod.streamFor(provider(fake.url), baseReq('r80-decode'), send, { firstByteTimeoutMs: 5000, idleTimeoutMs: 5000 })
    const t = chunks.filter((c) => c.done)
    assert.ok(!t[0].error, JSON.stringify(t[0]))
    const s = t[0].stats
    // 50 chars / 4 = 13 tokens estimated; the old wallclock figure would be
    // 13 / 1.2 s = ~11 tok/s, the decode figure is the tokens over the time
    // after the first token (ms here), so it is far above any wallclock value
    assert.equal(s.evalCount, 13)
    assert.ok(s.ttftMs >= 1100, `ttft ${s.ttftMs}`)
    assert.ok(s.decodeMs !== undefined && s.decodeMs < s.totalMs, `decodeMs ${s.decodeMs} vs totalMs ${s.totalMs}`)
    assert.ok(s.tokPerSec > 100, `tokPerSec ${s.tokPerSec} still looks wallclock-based`)
    fake.close()
})

await check('80 streamFor: prompt-progress chunks pass through and keep the first-token clock alive (1.5 s of progress, deadline 400 ms)', async () => {
  const fake = await fakeModel((req, res, body) => {
    sseHead(res)
    let p = 0
    const iv = setInterval(() => {
      p += 1000
      res.write(dataLine({ choices: [], prompt_progress: { total: 5000, cache: 0, processed: p, time_ms: p } }))
      if (p >= 5000) { clearInterval(iv); res.write(tok('done reading')); finish(res) }
    }, 300)
    res.on('close', () => clearInterval(iv))
    fake.lastBody = body
  })
  const { chunks, send } = collect()
  await streamForMod.streamFor(provider(fake.url), { ...baseReq('r80-e'), promptProgress: true }, send, { firstByteTimeoutMs: 400, idleTimeoutMs: 400 })
  const t = chunks.filter((c) => c.done)
  assert.ok(!t[0].error, JSON.stringify(t[0]))
  const prog = chunks.filter((c) => c.promptProgress)
  assert.ok(prog.length >= 4, JSON.stringify(prog))
  assert.deepEqual(prog.at(-1).promptProgress, { total: 5000, cache: 0, processed: 5000 })
  assert.equal(fake.lastBody.return_progress, true, 'the loopback engine was not asked for its progress')
  fake.close()
})

await check('80 openaiProvider: return_progress only when asked; a 400 to it gets the retry without it', async () => {
  const fake = await fakeModel((req, res, body, n) => {
    if (n === 1) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"unknown field"}}'); return }
    sseHead(res); res.write(tok('ok')); finish(res)
  })
  const { chunks, send } = collect()
  await streamForMod.streamFor(provider(fake.url, 'p80-400'), { ...baseReq('r80-f'), providerId: 'p80-400', promptProgress: true }, send, { firstByteTimeoutMs: 1000, idleTimeoutMs: 1000 })
  assert.equal(fake.requests[0].body.return_progress, true)
  assert.equal('return_progress' in fake.requests[1].body, false)
  assert.equal(chunks.filter((c) => c.content).map((c) => c.content).join(''), 'ok')
  const plain = collect()
  await streamForMod.streamFor(provider(fake.url, 'p80-plain'), { ...baseReq('r80-g'), providerId: 'p80-plain' }, plain.send, { firstByteTimeoutMs: 1000, idleTimeoutMs: 1000 })
  assert.equal('return_progress' in fake.requests[2].body, false, 'return_progress sent without being asked')
  fake.close()
})

/* ---------------- the agent loop ---------------- */

const dataFile = join(userDataDir, 'purr-data.json')
let sessionN = 0

/** One agent run against the fake; resolves with every event. */
async function runAgent(fake, { prompt = 'question', extraSettings = {}, onEvent, waitMs = 15000 } = {}) {
  const session = { id: `s80-${++sessionN}`, title: 't', messages: [], files: [], workFolder: null }
  writeFileSync(dataFile, JSON.stringify({
    version: store.SCHEMA_VERSION, sessions: [session], currentId: session.id, projects: [],
    settings: { endpoints: [{ id: 'fake-ep', kind: 'openai', baseUrl: fake.url, label: 'Fake engine' }], permMode: 'ask', ...extraSettings },
    selectedProvider: 'fake-ep', selectedModel: 'fake',
  }))
  await store.loadState()
  const t0 = Date.now()
  return new Promise((resolve, reject) => {
    const evs = []
    const timer = setTimeout(() => reject(new Error(`the run did not end in ${waitMs} ms: ${JSON.stringify(evs.map((e) => e.kind))}`)), waitMs)
    loop.startAgentRun({ sessionId: session.id, prompt, filePaths: [] }, (ev) => {
      evs.push({ ...ev, at: Date.now() - t0 })
      onEvent?.(ev)
      if (ev.kind === 'done' || (ev.kind === 'error' && ev.fatal)) { clearTimeout(timer); resolve(evs) }
    })
  })
}

process.env.PURR_TEST_STREAM_TIMEOUTS = '400,300'

await check('80 loop: a model that never answers is retried once, then ONE plain message names the engine; both requests aborted', async () => {
  const fake = await fakeModel(() => { /* accepts, never answers */ })
  const evs = await runAgent(fake)
  assert.equal(fake.requests.length, 2, 'not exactly one retry')
  await sleep(100)
  assert.ok(fake.requests.every((r) => r.closedByClient), 'a timed-out request stayed open')
  const done = evs.find((e) => e.kind === 'done')
  assert.equal(done.endedWithError, true)
  assert.match(done.summary, /^Fake engine is running but fake did not answer: The model timed out: nothing came for 0\.4 s \(no first token\), even after one retry\./)
  assert.deepEqual(done.engine, { providerId: 'fake-ep', label: 'Fake engine', managed: false })
  assert.equal(evs.filter((e) => e.kind === 'error').length, 0, 'the message is shown twice (error event + banner)')
  const waits = evs.filter((e) => e.kind === 'wait')
  assert.ok(waits.some((w) => w.phase === 'reading' && w.promptTokens > 0 && w.local === true), JSON.stringify(waits))
  assert.ok(waits.some((w) => w.phase === 'retry'), 'no retry phase')
  assert.ok(done.at < 3000, `took ${done.at} ms`)
  fake.close()
})

await check('80 loop: a model that recovers on the retry answers, no error', async () => {
  const fake = await fakeModel((req, res, body, n) => {
    if (n === 1) return
    sseHead(res); res.write(tok('The answer is 42.')); finish(res)
  })
  const evs = await runAgent(fake)
  const done = evs.find((e) => e.kind === 'done')
  assert.equal(done.summary, 'The answer is 42.')
  assert.ok(!done.endedWithError)
  fake.close()
})

await check('80 loop: a slow writer (time-scaled 3 s at 1 token / 60 ms, deadlines 400/300 ms) completes; generating phase with tokens and tok/s', async () => {
  const fake = await fakeModel((req, res) => {
    sseHead(res)
    setTimeout(() => {
      let i = 0
      const iv = setInterval(() => {
        if (++i > 50) { clearInterval(iv); finish(res); return }
        res.write(tok('word '))
      }, 60)
      res.on('close', () => clearInterval(iv))
    }, 250)
  })
  const evs = await runAgent(fake)
  const done = evs.find((e) => e.kind === 'done')
  assert.ok(!done.endedWithError, done.summary)
  assert.equal(done.summary.trim().split(/\s+/).length, 50)
  assert.ok(done.at > 2500, 'the stream was shorter than intended')
  const gen = evs.filter((e) => e.kind === 'wait' && e.phase === 'generating')
  assert.ok(gen.length >= 2 && gen.at(-1).tokens > 0 && gen.at(-1).tokPerSec > 0, JSON.stringify(gen.slice(-2)))
  assert.equal(fake.requests.length, 1)
  fake.close()
})

await check('80 loop: a stall mid-stream ends with the idle message after one retry', async () => {
  const fake = await fakeModel((req, res) => { sseHead(res); res.write(tok('I will now')) })
  const evs = await runAgent(fake)
  const done = evs.find((e) => e.kind === 'done')
  assert.equal(done.endedWithError, true)
  assert.match(done.summary, /stopped sending for 0\.3 s in the middle of its answer/)
  assert.equal(fake.requests.length, 2)
  fake.close()
})

await check('80 loop: engine prompt progress becomes the reading percent', async () => {
  const fake = await fakeModel((req, res) => {
    sseHead(res)
    let p = 0
    const iv = setInterval(() => {
      p += 2000
      res.write(dataLine({ choices: [], prompt_progress: { total: 6000, cache: 0, processed: p, time_ms: 1 } }))
      if (p >= 6000) { clearInterval(iv); res.write(tok('read it')); finish(res) }
    }, 1100)
    res.on('close', () => clearInterval(iv))
  })
  // progress every 1.1 s: longer than the 400 ms first-token deadline, so
  // only the progress chunks keep the request alive... they do not here:
  // relax the deadline for this check
  process.env.PURR_TEST_STREAM_TIMEOUTS = '1500,300'
  try {
    const evs = await runAgent(fake)
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.summary, 'read it')
    const reading = evs.filter((e) => e.kind === 'wait' && e.phase === 'reading' && typeof e.progress === 'number')
    assert.ok(reading.length >= 2, JSON.stringify(evs.filter((e) => e.kind === 'wait')))
    assert.ok(reading.some((w) => w.promptTokens === 6000 && Math.abs(w.progress - 2 / 3) < 0.01), JSON.stringify(reading))
    assert.equal(fake.requests[0].body.return_progress, true)
  } finally {
    process.env.PURR_TEST_STREAM_TIMEOUTS = '400,300'
    fake.close()
  }
})

await check('80 loop: Stop while the model reads aborts the request at once (connection closed)', async () => {
  const fake = await fakeModel(() => { /* never answers */ })
  process.env.PURR_TEST_STREAM_TIMEOUTS = '30000,30000'
  try {
    let runId = null
    const evs = await runAgent(fake, {
      onEvent: (ev) => {
        if (!runId && ev.kind === 'wait' && ev.phase === 'reading') { runId = ev.runId; setTimeout(() => loop.stopAgentRun(runId), 150) }
      },
      waitMs: 5000,
    })
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.summary, 'Stopped by user.')
    assert.ok(done.at < 2000)
    await sleep(100)
    assert.equal(fake.requests[0].closedByClient, true)
  } finally {
    process.env.PURR_TEST_STREAM_TIMEOUTS = '400,300'
    fake.close()
  }
})

await check('80 loop: Stop during a hanging tool (a search endpoint that never answers) ends the run at once', async () => {
  const search = createServer(() => { /* hangs */ })
  await new Promise((r) => search.listen(0, '127.0.0.1', r))
  const fake = await fakeModel((req, res) => {
    sseHead(res); res.write(tok('{"tool": "web_search", "args": {"query": "riemann"}}')); finish(res)
  })
  try {
    let stopped = false
    const evs = await runAgent(fake, {
      extraSettings: { fetchUrls: true, searchEndpoint: `http://127.0.0.1:${search.address().port}/search` },
      onEvent: (ev) => {
        if (!stopped && ev.kind === 'tool_call') { stopped = true; setTimeout(() => loop.stopAgentRun(ev.runId), 200) }
      },
      waitMs: 5000,
    })
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.summary, 'Stopped by user.')
    const call = evs.find((e) => e.kind === 'tool_call')
    assert.ok(done.at - call.at < 1500, `the stop waited for the tool: ${done.at - call.at} ms`)
  } finally {
    search.closeAllConnections?.(); search.close(); fake.close()
  }
})

await check('80 memory extraction never sends a request while an agent run is active (one-slot engines)', async () => {
  const memoryExtract = await import('../src/main/domains/agent-runtime/internal/memoryExtract.ts')
  const fake = await fakeModel(() => { /* never answers */ })
  process.env.PURR_TEST_STREAM_TIMEOUTS = '30000,30000'
  try {
    const session = { id: 's80-mem', title: 't', files: [], workFolder: null, messages: [1, 2, 3, 4, 5].map((i) => ({ role: i % 2 ? 'user' : 'agent', kind: 'text', text: `I like teal ${i}` })) }
    writeFileSync(dataFile, JSON.stringify({
      version: store.SCHEMA_VERSION, sessions: [session], currentId: session.id, projects: [],
      settings: { endpoints: [{ id: 'fake-ep', kind: 'openai', baseUrl: fake.url, label: 'Fake engine' }] },
      selectedProvider: 'fake-ep', selectedModel: 'fake',
    }))
    await store.loadState()
    let runId = null
    const ended = new Promise((resolve) => {
      runId = loop.startAgentRun({ sessionId: session.id, prompt: 'q', filePaths: [] }, (ev) => { if (ev.kind === 'done') resolve(ev) })
    })
    while (fake.requests.length === 0) await sleep(20)
    assert.equal(loop.isAnyRunActive(), true)
    const r = await memoryExtract.extractFactsForSession(session.id)
    assert.deepEqual(r, { extracted: 0 })
    await sleep(200)
    assert.equal(fake.requests.length, 1, 'the extraction sent a request during the run')
    loop.stopAgentRun(runId)
    await ended
    await sleep(50) // the run leaves the registry right after its done
    assert.equal(loop.isAnyRunActive(), false)
  } finally {
    process.env.PURR_TEST_STREAM_TIMEOUTS = '400,300'
    fake.close()
  }
})

await check('80 loop: the timeout message in plain words for each engine state', () => {
  const p = { label: 'Strata', baseUrl: 'http://127.0.0.1:8080', id: 'purr:strata' }
  assert.match(loop.modelTimeoutMessage(p, 'm', 'first-byte', 'X', 'down'), /^Strata is not answering: X, and it does not answer its status check either\. It may have stopped or be stuck\. Restart engine, then Retry\.$/)
  assert.match(loop.modelTimeoutMessage(p, 'm', 'first-byte', 'X', 'loading'), /^Strata is still loading the model/)
  assert.match(loop.modelTimeoutMessage({ ...p, id: 'manual:1' }, 'm', 'idle', 'X', 'up'), /Retry, or restart the engine\.$/)
  assert.match(loop.modelTimeoutMessage({ label: 'OpenAI', baseUrl: 'https://api.openai.com', id: 'c1' }, 'gpt', 'first-byte', 'X', 'unknown'), /^gpt did not answer: X, even after one retry\. Check the connection and Retry\.$/)
})

await check('80 loop source: no wall-clock cap on a model turn any more (STEP_TIMEOUT_MS is not used by the loop)', () => {
  const s = src('src/main/domains/agent-runtime/internal/loop.ts')
  assert.ok(!/STEP_TIMEOUT_MS/.test(s), 'the loop still reads STEP_TIMEOUT_MS')
  assert.ok(!/callModelWithStepTimeout/.test(s))
  assert.ok(/MCP_CALL_TIMEOUT_MS \+ 5000/.test(s), 'the MCP call has no backstop deadline')
})

/* ---------------- renderer ---------------- */

await check('80 fold: an error-ended done shows its message once (banner), never as the answer too; wait folds and clears', () => {
  assert.ok(agentView, 'agentView.ts did not import')
  const r = 'r80-fold'
  agentView.applyAgentEvent(r, { kind: 'wait', runId: r, phase: 'reading', since: 1, promptTokens: 10 })
  assert.equal(agentView.getView(r).wait.phase, 'reading')
  agentView.applyAgentEvent(r, { kind: 'wait', runId: r, phase: 'generating', since: 2, tokens: 450, tokPerSec: 11 })
  assert.equal(agentView.getView(r).tokens, 450)
  assert.equal(agentView.getView(r).speed, 11)
  const v = agentView.applyAgentEvent(r, { kind: 'done', runId: r, stats: { tokPerSec: 0, evalCount: 0 }, summary: 'Strata is not answering.', endedWithError: true, engine: { providerId: 'purr:strata', label: 'Strata', managed: true } })
  assert.equal(v.answer, '')
  assert.equal(v.error, 'Strata is not answering.')
  assert.equal(v.wait, null)
  assert.deepEqual(v.engine, { providerId: 'purr:strata', label: 'Strata', managed: true })
  // positive control: a normal done still shows its summary as the answer
  const q = 'r80-fold-ok'
  assert.equal(agentView.applyAgentEvent(q, { kind: 'done', runId: q, stats: { tokPerSec: 0, evalCount: 0 }, summary: 'Hello.' }).answer, 'Hello.')
})

await check('80 source: the run card has the status header + ticker, Retry and Restart engine on an error-ended run, no header Stop', () => {
  const s = src('src/renderer/src/domains/chat/internal/runCard.ts')
  // owner 2026-12-17: the live line is gone; the header status carries the
  // running state and the ticker keeps it (and the chip's total) in place
  assert.ok(/class="run-status"/.test(s), 'no running status in the card header')
  assert.ok(!/run-live|run-wait/.test(s), 'the live line is gone from the card')
  // positive control: the absence check is not vacuous
  assert.ok(/run-live/.test("line.className = 'run-live'"), 'the absence pattern finds a sample violation')
  assert.ok(/setInterval\(tickRunWaits, 1000\)/.test(s))
  assert.ok(/m\.endedWithError === true && m\.status !== 'running'/.test(s))
  assert.ok(/'Restart engine'/.test(s) && /restartManaged\(\)/.test(s) && /m\.engine\?\.managed === true/.test(s))
  assert.ok(!/link-stop/.test(s), 'the card header still has its own Stop')
  assert.ok(/'You: ' \+ n/.test(s))
  // owner 2026-12-17 (WIP): the bar's indeterminate pulse moved from an
  // inline animation to the .indet class (the CSS rule lives in index.html)
  assert.ok(/classList\.add\('indet'\)/.test(s), 'no indeterminate bar while reading')
})

await check('80 source: the composer Stop is a real .act button with a stop glyph, Esc stops, the steer hint and frame', () => {
  const html = src('src/renderer/index.html')
  assert.ok(/<button class="act" id="btnStopRun"[^>]*><svg[^>]*><rect [^>]*\/><\/svg>Stop<\/button>/.test(html), 'the Stop button')
  assert.ok(/id="steerHint"[^>]*>Send a note to the running task: it reads it on its next step\. Esc stops the task\.</.test(html))
  assert.ok(/\.composer\[data-steer\]\{box-shadow:var\(--shadow\),0 0 0 1px color-mix\(in srgb,var\(--accent\)/.test(html))
  const c = src('src/renderer/src/domains/chat/internal/composer.ts')
  assert.ok(/ev\.key !== 'Escape'/.test(c) && /stopActiveRun\(\)/.test(c))
})

await check('80 source: a steer note goes into the run card, never a steered: bubble; a refused note becomes a normal message', () => {
  const s = src('src/renderer/src/domains/chat/internal/send.ts')
  assert.ok(!/steered:/.test(s), 'the steered: bubble is still there')
  assert.ok(/steerTo\.msg\.notes\.push\(text\)/.test(s))
  assert.ok(/markRunInactive\(steerTo\.msg\)\s*\n\s*composerEl\.value = text/.test(s))
})

rmSync(tmpRoot, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
