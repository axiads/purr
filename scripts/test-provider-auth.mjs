#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Testele pentru suportul apiKey la providerii OpenAI-compatible: Basalt
 * (serverul cu qwen4) cere "Authorization: Bearer <key>" si raspunde 401
 * authentication_error fara ea (contract observat live, 2026-12-14).
 * Importa modulele .ts direct prin type stripping-ul Node 24 + hook-ul de
 * rezolvare pentru specifieri relativi fara extensie (pattern din test-parsers.mjs).
 * Zero dependinte externe.
 *
 * Row 33 additions: every model-call path in src/main (the agent loop, the
 * summary call, the memory auto-extraction, startChat) goes through the
 * streamFor helper, which always passes the endpoint's apiKey. Verified here
 * against the SAME fake keyed server: the summary path and the memory
 * extraction path see the Authorization header, the grep guard keeps the
 * adapters' streamChat imported only by the helper (with positive controls),
 * and the key never travels outside the Authorization header. memoryExtract.ts
 * pulls electron in (loop -> store / mcp), so 'electron' is mapped onto a stub
 * whose app.getPath points at a temp userData dir (pattern din test-memory.mjs).
 *
 * Rulare: node scripts/test-provider-auth.mjs
 * Controlul negativ cerut: apelurile FARA cheie trebuie esueze cu 401, nu sa
 * treaca pe furiș (si cele CU cheie trebuie reusite).
 */
import { registerHooks } from 'node:module'
import { createServer } from 'node:http'
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// row 33: temp userData for the electron stub (memoryExtract -> loop ->
// store -> app.getPath('userData')); the stub is built AFTER the temp dir so
// getPath returns a real, writable directory for the purr-data.json fixture.
const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-r33-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
/* stub electron: pentru importul memoryExtract -> loop -> store/mcp/tools;
   testele nu cheama dialog-ul sau ferestrele, doar app.getPath. */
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

// hook-ul trebuie inregistrat INAINTE de orice import .ts (importurile statice
// sunt ridicate, deci modulele testate se importa dinamic, mai jos)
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
          /* lasa eroarea originala sa propagate */
        }
      }
      throw e
    }
  },
})

const { normalizeSettings } = await import('../src/shared/settings.ts')
const { listModels, streamChat } = await import('../src/main/domains/providers/internal/openaiProvider.ts')
const { streamChat: ollamaStreamChat, listModels: ollamaListModels } = await import('../src/main/domains/providers/internal/ollamaProvider.ts')
const { buildSummaryRequest } = await import('../src/shared/summary.ts')
const { initMemoryDir, listFacts } = await import('../src/main/domains/memory/internal/memory.ts')
// row 33: helperul si caii apelante; fiecare import e prins intr-un catch, ca
// o lipso (de ex. pe main, inainte ca helperul sa existe) sa pice o verificare
// curat, nu intregul script
const streamMod = await import('../src/main/domains/providers/internal/streamFor.ts').catch(() => null)
const summaryMod = await import('../src/main/domains/agent-runtime/internal/summary.ts').catch(() => null)
const memoryExtractMod = await import('../src/main/domains/agent-runtime/internal/memoryExtract.ts').catch(() => null)

let passed = 0
let failed = 0
const allChunks = []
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

const KEY = 'test-key-123'
// forma reala a 401-ului Basalt: {"error":{"type":"authentication_error","message":"missing or wrong API key"}}
const authBad = { error: { type: 'authentication_error', message: 'missing or wrong API key' } }

// Serverul fake reproduce contractul observat al serverului: 401 fara Bearer,
// /v1/models listeaza qwen4, /v1/chat/completions e SSE cu delta + [DONE].
// Row 33: fiecare request e tinut minte (url, auth, corp) pentru asertiunile
// de header; /api/chat vorbeste NDJSON pentru dispatch-ul Ollama; un prompt de
// sistem cu marcherul de extragere primeste array-ul JSON pe care il asteapta
// parseOps; GET /observed raporteaza inregistrarea, fara auth.
const requests = []
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    const url = req.url ?? ''
    const auth = req.headers.authorization
    requests.push({ url, method: req.method, auth: auth ?? null, body })
    if (url === '/observed') {
      const chat = requests.filter((r) => r.url === '/v1/chat/completions' || r.url === '/api/chat')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        total: requests.length,
        chatCount: chat.length,
        chatAuths: chat.map((r) => r.auth),
        keyLeaks: requests.filter((r) => r.url.includes(KEY) || r.body.includes(KEY)).length,
      }))
      return
    }
    if (auth !== `Bearer ${KEY}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(authBad))
      return
    }
    // row 49 review: the keyed server's own /health (Basalt/Strata shape) for
    // the telemetry panel's server fields
    if (req.method === 'GET' && url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', model: 'qwen4', max_context: 262144, loaded: true }))
      return
    }
    if (req.method === 'GET' && url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen4' }] }))
      return
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      let payload = {}
      try { payload = JSON.parse(body) } catch { /* ramane gol */ }
      const sys = (Array.isArray(payload.messages) ? payload.messages : [])
        .filter((m) => m && m.role === 'system')
        .map((m) => String(m.content ?? ''))
        .join('\n')
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (sys.includes('Reply with a JSON array and nothing else')) {
        // row 88: grounded add-only shape - parseOps only keeps items whose
        // from names a user line (U1, U2) of the conversation
        const factsAnswer = '```json\n[{"target":"notes","fact":"the user likes terse answers","from":"U2"},{"target":"user","fact":"the user works on the purr app","from":"U1"}]\n```'
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: factsAnswer } }] })}\n\n`)
      } else {
        res.write('data: {"choices":[{"delta":{"content":"salut"}}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":" din basalt"}}]}\n\n')
      }
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    if (req.method === 'POST' && url === '/api/chat') {
      // NDJSON Ollama (row 33: dispatch-ul Ollama din streamFor)
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      res.write(JSON.stringify({ message: { role: 'assistant', content: 'salut' }, done: false }) + '\n')
      res.write(JSON.stringify({ message: { role: 'assistant', content: ' din basalt' }, done: false }) + '\n')
      res.write(JSON.stringify({ done: true, done_reason: 'stop', eval_count: 5, eval_duration: 1e9 }) + '\n')
      res.end()
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

await check('settings: normalizeSettings pastreaza apiKey-ul decupat', () => {
  const s = normalizeSettings({ endpoints: [{ kind: 'openai', baseUrl: 'http://x', apiKey: '  k1  ' }] })
  assert.equal(s.endpoints[0].apiKey, 'k1')
})
await check('settings: endpoint fara cheie nu receive camp apiKey', () => {
  const s = normalizeSettings({ endpoints: [{ kind: 'openai', baseUrl: 'http://x' }] })
  assert.equal(s.endpoints[0].apiKey, undefined)
})
await check('listModels cu cheie: qwen4 e listat', async () => {
  const models = await listModels(base, 'p1', KEY)
  assert.equal(models.length, 1)
  assert.equal(models[0].name, 'qwen4')
})
await check('listModels fara cheie: esueaza cu 401 (control negativ)', async () => {
  await assert.rejects(() => listModels(base, 'p1'), /401/)
})
await check('streamChat cu cheie: delta-urile ajung, apoi done', async () => {
  const chunks = []
  await streamChat(
    base,
    { requestId: 'r1', providerId: 'p1', model: 'qwen4', messages: [{ role: 'user', content: 'test' }] },
    (c) => chunks.push(c),
    KEY,
  )
  const text = chunks.filter((c) => c.content).map((c) => c.content).join('')
  assert.equal(text, 'salut din basalt')
  assert.equal(chunks[chunks.length - 1].done, true)
})
await check('streamChat fara cheie: chunk de eroare, nu trecut pe furis (control negativ)', async () => {
  const chunks = []
  await streamChat(
    base,
    { requestId: 'r2', providerId: 'p1', model: 'qwen4', messages: [{ role: 'user', content: 'test' }] },
    (c) => chunks.push(c),
  )
  const last = chunks[chunks.length - 1]
  assert.equal(last.done, true)
  assert.match(String(last.error), /401/)
})

/* ---------------- row 33: fiecare cale de model poarta cheia ---------------- */

const chatRequests = () => requests.filter((r) => r.url === '/v1/chat/completions' || r.url === '/api/chat')

await check('row 33: streamFor dispatch-eaza openai si vede Bearer', async () => {
  assert.ok(streamMod, 'src/main/domains/providers/internal/streamFor.ts exista')
  const chunks = []
  await streamMod.streamFor(
    { id: 'manual:r33', kind: 'openai', baseUrl: base, label: 'R33', detected: 'manual', online: true, apiKey: KEY },
    { requestId: 'r33-oai-1', providerId: 'manual:r33', model: 'qwen4', messages: [{ role: 'user', content: 'test' }] },
    (c) => { allChunks.push(c); chunks.push(c) },
  )
  const text = chunks.filter((c) => c.content).map((c) => c.content).join('')
  assert.equal(text, 'salut din basalt')
  assert.equal(chunks[chunks.length - 1].done, true)
  const last = chatRequests().at(-1)
  assert.equal(last.url, '/v1/chat/completions')
  assert.equal(last.auth, `Bearer ${KEY}`)
})
await check('row 33: streamFor openai fara cheie esueaza cu 401 (control negativ)', async () => {
  assert.ok(streamMod, 'src/main/domains/providers/internal/streamFor.ts exista')
  const chunks = []
  await streamMod.streamFor(
    { id: 'manual:r33b', kind: 'openai', baseUrl: base, label: 'R33', detected: 'manual', online: true },
    { requestId: 'r33-oai-2', providerId: 'manual:r33b', model: 'qwen4', messages: [{ role: 'user', content: 'test' }] },
    (c) => { allChunks.push(c); chunks.push(c) },
  )
  const last = chunks[chunks.length - 1]
  assert.equal(last.done, true)
  assert.match(String(last.error), /401/)
})
await check('row 33: streamFor dispatch-eaza ollama si trimite Bearer', async () => {
  assert.ok(streamMod, 'src/main/domains/providers/internal/streamFor.ts exista')
  const chunks = []
  await streamMod.streamFor(
    { id: 'manual:r33-oll', kind: 'ollama', baseUrl: base, label: 'R33 ollama', detected: 'manual', online: true, apiKey: KEY },
    { requestId: 'r33-oll-1', providerId: 'manual:r33-oll', model: 'qwen4', messages: [{ role: 'user', content: 'test' }] },
    (c) => { allChunks.push(c); chunks.push(c) },
  )
  const text = chunks.filter((c) => c.content).map((c) => c.content).join('')
  assert.equal(text, 'salut din basalt')
  assert.equal(chunks[chunks.length - 1].done, true)
  const last = chatRequests().at(-1)
  assert.equal(last.url, '/api/chat')
  assert.equal(last.auth, `Bearer ${KEY}`)
})
await check('row 33 review-1: listModels Ollama trimite cheia pe tags/ps/show', async () => {
  // server separat: pe fake-ul principal /api/tags ar face din endpoint un Ollama
  // la sonda de forma si ar schimba calea verificarii de extragere de mai jos
  const seen = []
  const oll = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization ?? null })
      const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
      if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, authBad)
      if (req.url === '/api/tags') return json(200, { models: [{ name: 'qwen4-oll', size: 1 }] })
      if (req.url === '/api/ps') return json(200, { models: [] })
      if (req.url === '/api/show') return json(200, { model_info: { 'qwen.context_length': 32768 } })
      return json(404, {})
    })
  })
  await new Promise((r) => oll.listen(0, '127.0.0.1', r))
  const ollBase = `http://127.0.0.1:${oll.address().port}`
  try {
    const metas = await ollamaListModels(ollBase, 'manual:r33-oll', KEY)
    assert.equal(metas.length, 1)
    assert.equal(metas[0].name, 'qwen4-oll')
    assert.equal(metas[0].contextLength, 32768, '/api/show a raspuns 401: cheia lipsea')
    assert.deepEqual(seen.map((r) => r.url).sort(), ['/api/ps', '/api/show', '/api/tags'])
    for (const r of seen) assert.equal(r.auth, `Bearer ${KEY}`, r.url)
    await assert.rejects(() => ollamaListModels(ollBase, 'manual:r33-oll'), /401/)
  } finally {
    oll.close()
  }
})
await check('row 33: ollamaStream fara cheie esueaza cu 401 (control negativ)', async () => {
  const chunks = []
  await ollamaStreamChat(
    base,
    { requestId: 'r33-oll-2', providerId: 'p', model: 'qwen4', messages: [{ role: 'user', content: 'test' }] },
    (c) => { allChunks.push(c); chunks.push(c) },
  )
  const last = chunks[chunks.length - 1]
  assert.equal(last.done, true)
  assert.match(String(last.error), /401/)
})

await check('row 33: calea de summary vede Authorization: Bearer', async () => {
  assert.ok(summaryMod, 'src/main/domains/agent-runtime/internal/summary.ts se importa')
  const messages = buildSummaryRequest(null, ['some material to summarize'], 4000)
  const before = requests.length
  const text = await summaryMod.callSummaryModel({
    provider: { id: 'manual:r33-sum', kind: 'openai', baseUrl: base, label: 'R33 summary', detected: 'manual', online: true, apiKey: KEY },
    model: 'qwen4',
    messages,
    requestId: 'summary-r33-1',
  })
  assert.equal(text, 'salut din basalt')
  const chat = requests.slice(before).filter((r) => r.url === '/v1/chat/completions')
  assert.equal(chat.length, 1, 'summary made no model call')
  assert.equal(chat[0].auth, `Bearer ${KEY}`)
})
await check('row 33: summary fara cheie intoarce null (control negativ)', async () => {
  assert.ok(summaryMod, 'src/main/domains/agent-runtime/internal/summary.ts se importa')
  const text = await summaryMod.callSummaryModel({
    provider: { id: 'manual:r33-nokey', kind: 'openai', baseUrl: base, label: 'R33 no key', detected: 'manual', online: true },
    model: 'qwen4',
    messages: [{ role: 'user', content: 'x' }],
    requestId: 'summary-r33-2',
  })
  assert.equal(text, null)
})

await check('row 33: extragerea automata din memorie vede Authorization: Bearer', async () => {
  assert.ok(memoryExtractMod, 'src/main/domains/agent-runtime/internal/memoryExtract.ts se importa (stub electron)')
  // fixture-ul de store: o sesiune cu 4 mesaje countate + un endpoint manual cu cheia
  writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
    version: 3,
    sessions: [{
      id: 'r33-extract-session',
      title: 'R33',
      mode: 'chat',
      files: [],
      messages: [
        { id: 'm1', role: 'user', kind: 'text', text: 'hello purr' },
        { id: 'm2', role: 'agent', kind: 'text', text: 'hello!' },
        { id: 'm3', role: 'user', kind: 'text', text: 'I like terse answers' },
        { id: 'm4', role: 'agent', kind: 'text', text: 'noted' },
      ],
      workFolder: null,
      created: Date.now(),
    }],
    settings: {
      endpoints: [{ id: 'manual:r33-extract', kind: 'openai', baseUrl: base, label: 'R33 extraction', detected: 'manual', online: true, apiKey: KEY }],
      defaultModel: 'qwen4',
    },
    selectedProvider: 'manual:r33-extract',
    selectedModel: 'qwen4',
  }))
  initMemoryDir(join(tmpRoot, 'memory'))
  // sonde deterministe: doar endpoint-ul manual e candidat (fara probe pe porturile default)
  process.env['PURR_TEST_HIDDEN'] = '1'
  process.env['PURR_TEST_NO_AUTO_PROBE'] = '1'
  const before = requests.length
  const result = await memoryExtractMod.extractFactsForSession('r33-extract-session')
  const chat = requests.slice(before).filter((r) => r.url === '/v1/chat/completions')
  assert.ok(chat.length >= 1, 'extraction made no model call')
  assert.equal(chat.at(-1).auth, `Bearer ${KEY}`)
  const payload = JSON.parse(chat.at(-1).body)
  // the curator prompt (row 88, grounded add-only) and the Current memory block it manages
  assert.ok(
    String(payload.messages?.[0]?.content ?? '').includes('Reply with a JSON array and nothing else'),
    'the request was not the extraction prompt',
  )
  assert.ok(
    String(payload.messages?.[1]?.content ?? '').includes('Current memory'),
    'the extraction request did not carry the Current memory block',
  )
  assert.equal(result.extracted, 2)
  const facts = await listFacts('global')
  assert.equal(facts.length, 2)
})

await check('row 49 review: the telemetry server fields of a keyed connection are read with its key', async () => {
  // the store holds the fixture above (loadState): manual:r33-extract carries KEY
  const detect = await import('../src/main/domains/providers/internal/detect.ts')
  const withKey = await detect.fetchServerInfo(base, 'openai', 'manual:r33-extract')
  const model = withKey.fields.find((f) => f.label === 'Model')
  assert.equal(model?.value, 'qwen4', JSON.stringify(withKey))
  assert.equal(withKey.fields.find((f) => f.label === 'Context')?.value, '262144')
  const healthAuths = requests.filter((r) => r.url === '/health').map((r) => r.auth)
  assert.ok(healthAuths.includes(`Bearer ${KEY}`), 'the /health request carried no key')
  // negative control: an unknown connection id sends no key and gets nothing
  const noKey = await detect.fetchServerInfo(base, 'openai', 'manual:unknown')
  assert.equal(noKey.fields.length, 0, JSON.stringify(noKey))
})

/** Statice si dinamice: orice cale prin care un modul ajunge la streamChat-ul
    unui adapter de provider. Review-1 (row 33): pe langa importul numit, un
    import namespace (`import * as oa` + `oa.streamChat`), un import default,
    un specificator cu extensie (`./openaiProvider.js`) si un `import()` /
    `require()` dinamic ocoleau scannerul initial; toate sunt marcate acum.
    Ramane permis doar importul numit fara streamChat (listModels) si `import type`. */
const ADAPTER_SPEC = /(?:^|\/)(?:ollama|openai|anthropic|preset)Provider(?:\.[cm]?[jt]s)?$/
function findStreamChatImporters(source) {
  const hits = []
  const staticRe = /\b(import|export)\s+(type\s+)?([^;'"`]*?)\s*\bfrom\s*['"]([^'"]+)['"]/g
  for (const m of source.matchAll(staticRe)) {
    const [, , typeOnly, clause, spec] = m
    if (!ADAPTER_SPEC.test(spec) || typeOnly) continue
    const named = /^\{[^}]*\}$/.test(clause.trim())
    if (!named || /\bstreamChat\b/.test(clause)) hits.push(spec)
  }
  const dynRe = /\b(?:import|require)\s*\(\s*['"`]([^'"`]+)['"`]/g
  for (const m of source.matchAll(dynRe)) {
    if (ADAPTER_SPEC.test(m[1])) hits.push(m[1])
  }
  return hits
}

await check('row 33: grep guard, doar streamFor importa streamChat din adaptere', () => {
  // positive controls: scannerul trebuie sa marcheze esantioane care incalca regula
  assert.equal(findStreamChatImporters("import { streamChat as openaiStream } from './openaiProvider'\n").length, 1, 'positive control: import pe un rand')
  assert.equal(findStreamChatImporters("import {\n  streamChat,\n} from '../providers/openaiProvider'\n").length, 1, 'positive control: import pe mai multe randuri')
  assert.equal(findStreamChatImporters("export { streamChat } from './ollamaProvider'\n").length, 1, 'positive control: re-export')
  assert.equal(findStreamChatImporters("import * as oa from './providers/openaiProvider'\nexport const x = oa.streamChat\n").length, 1, 'positive control: import namespace')
  assert.equal(findStreamChatImporters("export * from './ollamaProvider'\n").length, 1, 'positive control: re-export *')
  assert.equal(findStreamChatImporters("import { streamChat } from './providers/openaiProvider.js'\n").length, 1, 'positive control: specificator cu extensie')
  assert.equal(findStreamChatImporters("const m = await import('./providers/ollamaProvider')\nm.streamChat\n").length, 1, 'positive control: import() dinamic')
  assert.equal(findStreamChatImporters("const m = require('./openaiProvider')\n").length, 1, 'positive control: require')
  // row 51: the new adapters join the guard (strengthened, not weakened)
  assert.equal(findStreamChatImporters("import { streamChat } from './anthropicProvider'\n").length, 1, 'positive control: anthropicProvider')
  assert.equal(findStreamChatImporters("import { streamPresetChat } from './presetProvider'\n").length, 0, 'streamPresetChat is not streamChat')
  assert.equal(findStreamChatImporters("import { listModels as openaiList } from './openaiProvider'\nimport { streamFor } from './streamFor'\n").length, 0, 'un import de listModels nu este marcat')
  assert.equal(findStreamChatImporters("import type { RawShow } from './ollamaProvider'\n").length, 0, 'un import type nu este marcat')
  // arborele real: doar helperul are voie sa importe streamChat din adaptere
  const root = fileURLToPath(new URL('../src/main/', import.meta.url))
  const violators = []
  let helperHits = 0
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) { walk(p); continue }
      if (!ent.name.endsWith('.ts')) continue
      const hits = findStreamChatImporters(readFileSync(p, 'utf8'))
      if (hits.length === 0) continue
      if (ent.name === 'streamFor.ts') helperHits = hits.length
      else violators.push(`${p.slice(root.length)}: ${hits.join(', ')}`)
    }
  }
  walk(root)
  // positive control pe codul real: scannerul gasste intr-adevar importurile helperului
  assert.ok(helperHits >= 2, `scannerul a gasit ${helperHits} importuri streamChat in streamFor.ts (se asteptau ambele adaptere)`)
  assert.deepEqual(violators, [], `module care importa streamChat in afara de streamFor.ts: ${violators.join('; ')}`)
})

await check('row 33: cheia nu calatoreste in afara header-ului Authorization', async () => {
  const obs = await fetch(`${base}/observed`).then((r) => r.json())
  assert.ok(obs.chatCount >= 5, `se asteptau request-uri de chat din verificarile row 33, s-au numarat ${obs.chatCount}`)
  assert.equal(obs.keyLeaks, 0, 'cheia a aparut intr-un URL sau intr-un corp')
  for (const c of allChunks) {
    assert.ok(!JSON.stringify(c).includes(KEY), 'un chunk de chat a purtat cheia')
  }
})

await check('row 33: niciun console.* in src/main (un log care ar purta cheia nu exista)', () => {
  // positive control: modelul trebuie sa marcheze un sample care logheaza
  assert.match('console.log("x")', /console\s*\.\s*(?:log|error|warn|info|debug|trace)\s*\(/)
  const root = fileURLToPath(new URL('../src/main/', import.meta.url))
  const offenders = []
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) { walk(p); continue }
      if (!ent.name.endsWith('.ts')) continue
      const m = readFileSync(p, 'utf8').match(/console\s*\.\s*(?:log|error|warn|info|debug|trace)\s*\(/)
      if (m) offenders.push(`${p.slice(root.length)}: ${m[0]}`)
    }
  }
  walk(root)
  assert.deepEqual(offenders, [], `console.* gasit in src/main: ${offenders.join('; ')}`)
})

server.close()
rmSync(tmpRoot, { recursive: true, force: true })
console.log(failed === 0 ? `ALL_CHECKS_PASSED (${passed})` : `${failed} CHECK(S) FAILED`)
process.exit(failed === 0 ? 0 : 1)