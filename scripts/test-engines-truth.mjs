#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 82 (engines-manager-truth) unit tests: the manager and the connections
 * show what is really installed.
 *
 *  (1) one server is one connection: serverKey / autoCoveredBySaved, and
 *      detect.ts candidates() drops the auto candidate a saved (purr-managed)
 *      connection already names (localhost = 127.0.0.1, no /v1);
 *  (2) the installed models: Strata's served pack (GET /health + /v1/models),
 *      Ollama's /api/tags + /api/ps, the files purr downloaded; Running,
 *      Remove only where purr put the model (Ollama: the documented DELETE
 *      /api/delete, only for a tag purr pulled; Strata: never), the
 *      renderer's action rules (Tune only on installed rows, models only for
 *      installed engines);
 *  (2)+(3) Optimize: never suggests the loaded model, says Use for one on
 *      disk, Strata and Basalt findings (small context, drafting off, model
 *      too large) and 'Nothing looks off' when nothing applies;
 *  (5) the 'system' badge knows when purr's own Strata install ran;
 *  detection: the Strata installers' data-dir layout and STRATA_BIN_DIR;
 *  'Use an existing install...': a picked binary that fails its documented
 *      check is refused with a plain message and nothing is saved; a valid
 *      one is saved and detected.
 *
 * Every engine endpoint is a node:http fake on a loopback ephemeral port
 * (listen(0, '127.0.0.1')) answering the documented shapes (Ollama
 * docs/api.md; Niko1221/Strata docs/DETAILS.md 'Using it' and the /health
 * example of api-docs strata/README.md). No real network, no real engine, no
 * default port (11434 / 1234 / 8080 / 8091), no ~/.config/purr: temp dirs only.
 *
 * Run: node scripts/test-engines-truth.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-r82-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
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
        } catch { /* the original error */ }
      }
      throw e
    }
  },
})

// hidden test mode: the default probe ports move onto unused ephemeral
// numbers, so nothing here can reach 11434 / 1234 / 8080 even by mistake
process.env.PURR_TEST_HIDDEN = '1'
delete process.env.PURR_TEST_NO_AUTO_PROBE
delete process.env.PURR_OLLAMA_URL

const { serverKey, autoCoveredBySaved, runningWizardTiles } = await import('../src/shared/settings.ts')
const installed = await import('../src/main/domains/setup/internal/installed.ts')
const { detectEngines } = await import('../src/main/domains/setup/internal/engines.ts')
const { SetupManager } = await import('../src/main/domains/setup/internal/manager.ts')
const { loadCatalog } = await import('../src/main/domains/setup/internal/catalog.ts')
const { buildOptimizeReport, readBasaltConfig, draftingOffFinding, tooLargeFinding } = await import('../src/main/domains/setup/internal/optimize.ts')
const { recommend } = await import('../src/main/domains/setup/internal/recommend.ts')
const setupPlan = await import('../src/renderer/src/setupPlan.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/* ---------------- fakes ---------------- */

function startFake(handler) {
  return new Promise((resolve) => {
    const seen = []
    const srv = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body })
        handler(req, res, body)
      })
    })
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      resolve({ url: `http://127.0.0.1:${port}`, port, seen, close: () => new Promise((r) => srv.close(() => r())) })
    })
  })
}
const json = (res, obj, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

/** Strata: /health as api-docs strata/README.md shows it, /v1/models with
 *  the loaded model only (docs/DETAILS.md 'Metadata'). */
function strataFake({ id = 'inkling-2-mini-sq-10', ctx = 131072, loaded = true } = {}) {
  return startFake((req, res) => {
    if (req.url === '/health') return json(res, { status: 'ok', max_context: ctx, model: id, images: false, api_key: false, loaded, service: 'strata' })
    if (req.url === '/v1/models') return json(res, { object: 'list', data: [{ id, object: 'model', created: 0, owned_by: 'strata', max_model_len: ctx, context_length: ctx }] })
    json(res, { error: { message: 'not found' } }, 404)
  })
}

/** Ollama: GET /api/tags, GET /api/ps, DELETE /api/delete, POST /api/generate
 *  (unload) - docs/api.md shapes. */
function ollamaFake({ tags = [], loaded = [] } = {}) {
  const state = { tags: [...tags] }
  return startFake((req, res, body) => {
    if (req.url === '/api/tags') return json(res, { models: state.tags.map((t) => ({ name: t, model: t, size: 2019393189, digest: 'x', details: {} })) })
    if (req.url === '/api/ps') return json(res, { models: loaded.map((t) => ({ name: t, model: t, size: 2019393189, size_vram: 2019393189 })) })
    if (req.url === '/api/generate') return json(res, { model: JSON.parse(body || '{}').model, done: true, done_reason: 'unload' })
    if (req.url === '/api/delete' && req.method === 'DELETE') {
      const m = JSON.parse(body || '{}').model
      const i = state.tags.indexOf(m)
      if (i < 0) { res.writeHead(404); return res.end() }
      state.tags.splice(i, 1)
      res.writeHead(200)
      return res.end()
    }
    res.writeHead(404)
    res.end()
  })
}

function hw(overrides = {}) {
  return {
    platform: 'linux', arch: 'x64', cpuModel: 'Test CPU', cpuCores: 8, totalRamMiB: 16384, gpus: [],
    glibc: '2.35', modelsDir: '/tmp/purr-test-models', freeDiskMiB: 100000, notes: [], ...overrides,
  }
}
// the owner's Mac of the screenshot: 32 GB unified -> 22.4 GiB budget
const HW_MAC = hw({ platform: 'darwin', arch: 'arm64', totalRamMiB: 32768, unifiedMiB: 32768, glibc: undefined })

const CATALOG = loadCatalog()

function makeManager(over = {}) {
  const enginesDir = over.enginesDir ?? mkdtempSync(join(tmpRoot, 'engines-'))
  const modelsDir = over.modelsDirPath ?? mkdtempSync(join(tmpRoot, 'models-'))
  const settings = over.settings ?? { endpoints: [], managedEngine: null }
  const mgr = new SetupManager({
    enginesDir,
    modelsDir: () => modelsDir,
    getSettings: () => settings,
    setSettings: (next) => Object.assign(settings, next),
    hardware: async () => over.hardware ?? hw(),
    catalog: () => CATALOG,
    probePort: over.probePort ?? (async () => null),
    probeStrataSignal: async () => false,
    homeDir: over.homeDir ?? mkdtempSync(join(tmpRoot, 'home-')),
    pathEnv: '',
    ...(over.ollamaBaseUrl ? { ollamaBaseUrl: over.ollamaBaseUrl } : { ollamaBaseUrl: 'http://127.0.0.1:9' }),
    ...(over.strataBaseUrl ? { strataBaseUrl: over.strataBaseUrl } : { strataBaseUrl: 'http://127.0.0.1:9' }),
    ...(over.detectEnv ? { detectEnv: over.detectEnv } : {}),
    engineCheckTimeoutMs: 5000,
  })
  return { mgr, enginesDir, modelsDir, settings }
}

function fakeBinary(dir, name, script) {
  mkdirSync(dir, { recursive: true })
  const p = join(dir, name)
  writeFileSync(p, `#!/usr/bin/env node\n${script}\n`)
  chmodSync(p, 0o755)
  return p
}

/* ================= (1) one server, one connection ================= */

await check('(1) serverKey: localhost = 127.0.0.1, no /v1, default ports', () => {
  assert.equal(serverKey('http://localhost:8080'), '127.0.0.1:8080')
  assert.equal(serverKey('http://127.0.0.1:8080/v1'), '127.0.0.1:8080')
  assert.equal(serverKey('http://127.0.0.1:8080/v1/'), '127.0.0.1:8080')
  assert.equal(serverKey('http://[::1]:8080'), '127.0.0.1:8080')
  assert.equal(serverKey('https://api.example.com'), 'api.example.com:443')
  assert.equal(serverKey('not a url'), null)
  // negative controls: another port, another host
  assert.notEqual(serverKey('http://localhost:8081'), serverKey('http://127.0.0.1:8080'))
  assert.notEqual(serverKey('http://192.0.2.7:8080'), serverKey('http://127.0.0.1:8080'))
})

await check('(1) autoCoveredBySaved: the managed Strata covers the auto OpenAI-compatible on its address', () => {
  const saved = [{ id: 'purr:strata', baseUrl: 'http://127.0.0.1:8080', label: 'purr Strata' }]
  assert.equal(autoCoveredBySaved('http://localhost:8080', saved), true)
  assert.equal(autoCoveredBySaved('http://localhost:1234', saved), false)
  // a cloud preset never covers a local auto candidate
  assert.equal(autoCoveredBySaved('http://localhost:8080', [{ baseUrl: 'http://127.0.0.1:8080', preset: 'openai' }]), false)
  // the wizard still marks the Strata tile running through purr:strata
  assert.deepEqual(runningWizardTiles(['strata', 'ollama'], [{ id: 'purr:strata', online: true }]), ['strata'])
})

await check('(1) detect.ts candidates(): the auto candidate on the managed connection\'s server is dropped', async () => {
  // the auto 8080 candidate moves onto an ephemeral port (hidden mode), the
  // saved purr Strata names the same server as 127.0.0.1:<port>/v1
  const port = 47000 + Math.floor(Math.random() * 1000)
  process.env.PURR_TEST_PROBE_PORTS = `11434=${port + 1},1234=${port + 2},8080=${port}`
  const write = (endpoints) => writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
    version: 3, sessions: [], projects: [], settings: { version: 3, endpoints },
  }))
  const { loadState } = await import('../src/main/domains/memory/internal/store.ts')
  const detect = await import('../src/main/domains/providers/internal/detect.ts')
  // positive control: without the saved connection the auto candidate is there
  write([])
  await loadState()
  let ids = detect.candidates().map((c) => c.id)
  assert.ok(ids.includes('auto-openai-8080'), ids.join(','))
  write([{ id: 'purr:strata', kind: 'openai', baseUrl: `http://localhost:${port}/v1`, label: 'purr Strata', detected: 'manual', online: true }])
  await loadState()
  const cands = detect.candidates()
  ids = cands.map((c) => c.id)
  assert.ok(ids.includes('purr:strata'), ids.join(','))
  assert.ok(!ids.includes('auto-openai-8080'), `the duplicate is still offered: ${ids.join(',')}`)
  // the other auto candidates stay
  assert.ok(ids.includes('auto-ollama') && ids.includes('auto-openai'), ids.join(','))
  delete process.env.PURR_TEST_PROBE_PORTS
})

/* ================= (2) the installed models ================= */

await check('(2) listModels: the pack Strata serves is installed + running; no Remove without Strata\'s inventory (owner 2026-12-17: the delete plan needs it)', async () => {
  const strata = await strataFake()
  const { mgr } = makeManager({
    strataBaseUrl: strata.url,
    probePort: async (u) => (u === strata.url ? 'openai' : null),
  })
  try {
    const list = await mgr.listModels()
    const m = list.find((x) => x.id === 'strata-inkling-2-mini-sq-10')
    assert.ok(m)
    assert.equal(m.downloaded, true)
    assert.equal(m.running, true)
    assert.notEqual(m.removable, true, 'no Strata CLI here: purr cannot plan the delete')
    // the other packs are not installed
    assert.equal(list.find((x) => x.id === 'strata-inkling-2-mini-sq-15').downloaded, false)
    assert.ok(strata.seen.some((r) => r.url === '/health') && strata.seen.some((r) => r.url === '/v1/models'))
    // the renderer rules: no Use on the running one, no Download
    assert.deepEqual(setupPlan.modelActions('strata', m), [])
    assert.equal(setupPlan.canTune('strata', m), true)
  } finally {
    await strata.close()
  }
})

await check('(2) listModels: a Strata pack outside the catalog is listed as installed (strata:<id>)', async () => {
  const strata = await strataFake({ id: 'qwen3.8-custom-pack', loaded: false })
  const { mgr } = makeManager({ strataBaseUrl: strata.url, probePort: async (u) => (u === strata.url ? 'openai' : null) })
  try {
    const list = await mgr.listModels()
    const m = list.find((x) => x.id === 'strata:qwen3.8-custom-pack')
    assert.ok(m, list.filter((x) => x.engine === 'strata').map((x) => x.id).join(','))
    assert.equal(m.downloaded, true)
    assert.notEqual(m.running, true, '/health loaded:false is not running')
    assert.deepEqual(setupPlan.modelActions('strata', m), [], 'not in Strata\'s inventory: no Use (no run config), no Remove (no plan)')
  } finally {
    await strata.close()
  }
})

await check('(2) listModels: Ollama tags (/api/tags) and the loaded one (/api/ps); Remove for every tag (owner 2026-12-17)', async () => {
  const ollama = await ollamaFake({ tags: ['qwen3:4b', 'mistral:latest'], loaded: ['qwen3:4b'] })
  const { mgr, enginesDir } = makeManager({ ollamaBaseUrl: ollama.url })
  try {
    installed.recordOllamaPull(enginesDir, 'qwen3:4b', true)
    const list = await mgr.listModels()
    const cat = list.find((x) => x.id === 'ollama-qwen3-4b')
    assert.equal(cat.downloaded, true)
    assert.equal(cat.running, true)
    assert.equal(cat.removable, true)
    const extra = list.find((x) => x.id === 'ollama:mistral:latest')
    assert.ok(extra, 'a tag outside the catalog is listed')
    assert.equal(extra.downloaded, true)
    assert.equal(extra.removable, true, 'owner 2026-12-17: a tag purr did not pull can be deleted too')
    assert.equal(list.find((x) => x.id === 'ollama-gemma3-4b').downloaded, false)
  } finally {
    await ollama.close()
  }
})

await check('(2) remove: any Ollama tag goes through DELETE /api/delete (unloaded first)', async () => {
  const ollama = await ollamaFake({ tags: ['qwen3:4b', 'mistral:latest'], loaded: ['qwen3:4b'] })
  const { mgr, enginesDir } = makeManager({ ollamaBaseUrl: ollama.url })
  try {
    installed.recordOllamaPull(enginesDir, 'qwen3:4b', true)
    assert.equal(await mgr.remove({ modelId: 'ollama-qwen3-4b' }), true)
    const del = ollama.seen.find((r) => r.url === '/api/delete')
    assert.equal(del.method, 'DELETE')
    assert.deepEqual(JSON.parse(del.body), { model: 'qwen3:4b' })
    const unload = ollama.seen.find((r) => r.url === '/api/generate')
    assert.deepEqual(JSON.parse(unload.body), { model: 'qwen3:4b', keep_alive: 0 })
    assert.ok(ollama.seen.indexOf(unload) < ollama.seen.indexOf(del), 'unloaded before the delete')
    assert.equal(installed.ollamaPulledByPurr(enginesDir).has('qwen3:4b'), false, 'the record forgets it')
    // owner 2026-12-17: a tag purr did not pull is deleted the same way
    assert.equal(await mgr.remove({ modelId: 'ollama:mistral:latest' }), true)
    assert.ok(ollama.seen.some((r) => r.url === '/api/delete' && JSON.parse(r.body).model === 'mistral:latest'))
  } finally {
    await ollama.close()
  }
})

await check('(2) remove: a GGUF in purr\'s models folder is deleted, with or without purr\'s sidecar (owner 2026-12-17)', async () => {
  const { mgr, modelsDir } = makeManager()
  writeFileSync(join(modelsDir, 'mine.gguf'), 'x')
  const catFile = CATALOG.find((m) => m.engine === 'llamacpp').source.file
  writeFileSync(join(modelsDir, catFile), 'y')
  const list = await mgr.listModels()
  const local = list.find((x) => x.id === 'hf:local/mine.gguf')
  assert.equal(local.removable, true)
  assert.equal(await mgr.remove({ modelId: 'hf:local/mine.gguf' }), true)
  assert.equal(existsSync(join(modelsDir, 'mine.gguf')), false, 'the file goes')
  const cat = list.find((x) => x.downloaded && x.engine === 'llamacpp' && !x.custom)
  assert.equal(cat.removable, true)
  assert.equal(cat.fileName, catFile)
  assert.equal(await mgr.remove({ modelId: cat.id }), true)
  assert.equal(existsSync(join(modelsDir, catFile)), false)
})

await check('(2) remove: a deleted model is no longer any engine\'s default (owner 2026-12-17)', async () => {
  const settings = { endpoints: [], managedEngine: null, engineDefaultModel: { llamacpp: 'hf:local/gone.gguf', strata: 'strata:other' } }
  const { mgr, modelsDir } = makeManager({ settings })
  writeFileSync(join(modelsDir, 'gone.gguf'), 'x')
  assert.equal(await mgr.remove({ modelId: 'hf:local/gone.gguf' }), true)
  assert.deepEqual(settings.engineDefaultModel, { strata: 'strata:other' })
})

await check('(2) the renderer rules: Tune only on installed rows; models only for installed or running engines', () => {
  const m = (over) => ({ id: 'x', engine: 'llamacpp', label: 'x', sizeBytes: 1, downloaded: false, custom: false, ...over })
  assert.equal(setupPlan.canTune('llamacpp', m({})), false, 'no Tune on a Download row')
  assert.equal(setupPlan.canTune('llamacpp', m({ downloaded: true })), true)
  assert.equal(setupPlan.canTune('vllm', m({ downloaded: true })), false)
  assert.equal(setupPlan.engineHasModels(undefined), false)
  assert.equal(setupPlan.engineHasModels({ installed: 'none', running: false }), false)
  assert.equal(setupPlan.engineHasModels({ installed: 'none', running: true }), true)
  assert.equal(setupPlan.engineHasModels({ installed: 'system', running: false }), true)
})

/* ================= (2)+(3) Optimize ================= */

await check('(2) Optimize never offers the model Strata already serves (the owner\'s Mac); one on disk says Use', async () => {
  const strata = await strataFake()
  try {
    const engines = [{ id: 'strata', installed: 'system', running: true, baseUrl: strata.url, supported: true }]
    const recs = recommend({ hardware: HW_MAC, engines, catalog: CATALOG })
    assert.equal(recs[0].model.id, 'strata-inkling-2-mini-sq-10', 'positive control: the running pack is the first recommendation')
    const report = await buildOptimizeReport({ engines, hardware: HW_MAC, catalog: CATALOG, defaultPorts: [] })
    const e = report.engines.find((x) => x.id === 'strata')
    assert.ok(e)
    assert.equal(e.loadedModel, 'inkling-2-mini-sq-10')
    assert.notEqual(e.suggestion?.modelId, 'strata-inkling-2-mini-sq-10')
    // nothing applies: 'Nothing looks off' (no finding)
    assert.deepEqual(e.findings.map((f) => f.kind), [])
    // a suggestion already on disk is marked installed (the panel says Use)
    if (e.suggestion) {
      const r2 = await buildOptimizeReport({ engines, hardware: HW_MAC, catalog: CATALOG, defaultPorts: [], installedIds: [e.suggestion.modelId] })
      assert.equal(r2.engines.find((x) => x.id === 'strata').suggestion.installed, true)
    }
  } finally {
    await strata.close()
  }
})

await check('(3) Optimize for Strata: small context (with the --context step), MTP off in purr\'s launch, model too large', async () => {
  const strata = await strataFake({ id: 'hy4-flash-sq-128', ctx: 8192 })
  try {
    const engines = [{ id: 'strata', installed: 'system', running: true, baseUrl: strata.url, supported: true, startedByPurr: true }]
    const report = await buildOptimizeReport({
      engines, hardware: HW_MAC, catalog: CATALOG, defaultPorts: [],
      managedInfo: { strata: { catalogId: 'strata-hy4-flash-sq-128', draftingOff: true } },
    })
    const kinds = report.engines.find((x) => x.id === 'strata').findings.map((f) => f.kind)
    assert.ok(kinds.includes('small-context'), kinds.join(','))
    assert.ok(kinds.includes('drafting-off'), kinds.join(','))
    assert.ok(kinds.includes('model-too-large'), kinds.join(','))
    // an unmanaged Strata with the same small context gets the documented step
    const r2 = await buildOptimizeReport({ engines: [{ ...engines[0], startedByPurr: false }], hardware: HW_MAC, catalog: CATALOG, defaultPorts: [] })
    const small = r2.engines[0].findings.find((f) => f.kind === 'small-context')
    assert.equal(small.step.copyText, '--context 32k')
    assert.ok(!r2.engines[0].findings.some((f) => f.kind === 'drafting-off'), 'purr reads only its own launch for drafting')
  } finally {
    await strata.close()
  }
})

await check('(3) Optimize for Basalt: purr\'s config (max-context 8192 default, spec 0) gives small context + drafting off', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'basalt-'))
  const cfg = join(dir, 'basalt_config.json')
  writeFileSync(cfg, JSON.stringify({ version: 2, models: [{ model: 'x.basalt', alias: 'x', gpu: 0, kv: 'fp16', spec: 0 }], server: { host: '127.0.0.1', port: 1 } }))
  assert.deepEqual(readBasaltConfig(cfg), { contextTokens: 8192, spec: 0 })
  const engines = [{ id: 'basalt', installed: 'purr', running: true, baseUrl: 'http://127.0.0.1:9', supported: true, startedByPurr: true }]
  const report = await buildOptimizeReport({ engines, hardware: hw(), catalog: CATALOG, defaultPorts: [], managedInfo: { basalt: { catalogId: null, basaltConfigPath: cfg } } })
  const kinds = report.engines[0].findings.map((f) => f.kind)
  assert.ok(kinds.includes('small-context') && kinds.includes('drafting-off'), kinds.join(','))
  // positive control: a config with a long context and drafting on is clean
  writeFileSync(cfg, JSON.stringify({ version: 2, models: [{ model: 'x.basalt', 'max-context': 65536 }] }))
  const ok = await buildOptimizeReport({ engines, hardware: hw(), catalog: CATALOG, defaultPorts: [], managedInfo: { basalt: { catalogId: null, basaltConfigPath: cfg } } })
  assert.deepEqual(ok.engines[0].findings.map((f) => f.kind), [])
  assert.equal(draftingOffFinding('basalt', false), null)
  assert.equal(tooLargeFinding(CATALOG.find((m) => m.id === 'strata-inkling-2-mini-sq-10'), HW_MAC), null)
})

/* ================= detection + the system badge ================= */

await check('detection: the vLLM purr installed in its venv (<enginesDir>/vllm/.venv) is purr\'s install', async () => {
  const enginesDir = mkdtempSync(join(tmpRoot, 'eng-vllm-'))
  const base = { platform: 'linux', enginesDir, hardware: hw(), homeDir: mkdtempSync(join(tmpRoot, 'home-')), pathEnv: '', probePort: async () => null }
  let v = (await detectEngines(base)).find((s) => s.id === 'vllm')
  assert.equal(v.installed, 'none', 'negative control')
  const bin = fakeBinary(join(enginesDir, 'vllm', '.venv', 'bin'), 'vllm', 'console.log("vllm")')
  v = (await detectEngines(base)).find((s) => s.id === 'vllm')
  assert.equal(v.installed, 'purr')
  assert.equal(v.binary, bin)
})

await check('detection: the Strata installers\' data dir (STRATA_DATA_DIR, XDG / ~/.local/share/strata) and STRATA_BIN_DIR', async () => {
  const home = mkdtempSync(join(tmpRoot, 'home-'))
  const base = { platform: 'linux', enginesDir: mkdtempSync(join(tmpRoot, 'eng-')), hardware: hw(), homeDir: home, pathEnv: '', probePort: async () => null }
  // nothing there: not installed (negative control)
  let st = (await detectEngines({ ...base, env: {} })).find((s) => s.id === 'strata')
  assert.equal(st.installed, 'none')
  // the default data dir of install.sh: ~/.local/share/strata/terminal/current/bin/strata
  const def = fakeBinary(join(home, '.local', 'share', 'strata', 'terminal', 'current', 'bin'), 'strata', 'console.log("strata 0.2.30")')
  st = (await detectEngines({ ...base, env: {} })).find((s) => s.id === 'strata')
  assert.equal(st.installed, 'system')
  assert.equal(st.binary, def)
  rmSync(def)
  // STRATA_DATA_DIR
  const data = mkdtempSync(join(tmpRoot, 'sdata-'))
  const viaData = fakeBinary(join(data, 'terminal', 'current', 'bin'), 'strata', 'console.log("strata")')
  st = (await detectEngines({ ...base, env: { STRATA_DATA_DIR: data } })).find((s) => s.id === 'strata')
  assert.equal(st.binary, viaData)
  // STRATA_BIN_DIR wins (it is checked first, like the link install.sh makes)
  const binDir = mkdtempSync(join(tmpRoot, 'sbin-'))
  const viaBin = fakeBinary(binDir, 'strata', 'console.log("strata")')
  st = (await detectEngines({ ...base, env: { STRATA_DATA_DIR: data, STRATA_BIN_DIR: binDir } })).find((s) => s.id === 'strata')
  assert.equal(st.binary, viaBin)
  assert.notEqual(st.systemByPurr, true)
  st = (await detectEngines({ ...base, env: { STRATA_BIN_DIR: binDir }, strataByPurr: true })).find((s) => s.id === 'strata')
  assert.equal(st.systemByPurr, true, 'the system badge knows purr ran the installer')
})

await check('(5) the record of purr\'s own Strata install feeds the system badge through the manager', async () => {
  const home = mkdtempSync(join(tmpRoot, 'home-'))
  fakeBinary(join(home, '.local', 'bin'), 'strata', 'console.log("strata")')
  const { mgr, enginesDir } = makeManager({ homeDir: home })
  let st = (await mgr.probe()).engines.find((s) => s.id === 'strata')
  assert.equal(st.installed, 'system')
  assert.notEqual(st.systemByPurr, true)
  installed.recordStrataInstall(enginesDir)
  st = (await mgr.probe()).engines.find((s) => s.id === 'strata')
  assert.equal(st.systemByPurr, true)
})

/* ================= 'Use an existing install...' ================= */

await check('use an existing install: a picked binary that fails --version is refused with a plain message, nothing saved', async () => {
  const { mgr, enginesDir } = makeManager()
  const bad = fakeBinary(mkdtempSync(join(tmpRoot, 'bad-')), 'strata', 'process.exit(3)')
  const res = await mgr.adoptEngineBinary('strata', bad)
  assert.equal(res.ok, false)
  assert.match(res.message, /does not look like Strata/)
  assert.match(res.message, /--version/)
  assert.match(res.message, /exited with code 3/)
  assert.equal(existsSync(join(enginesDir, 'engine-paths.json')), false)
  // a file that does not exist
  const gone = await mgr.adoptEngineBinary('strata', join(tmpRoot, 'nope', 'strata'))
  assert.equal(gone.ok, false)
  assert.match(gone.message, /does not exist/)
  const st = (await mgr.probe()).engines.find((s) => s.id === 'strata')
  assert.equal(st.installed, 'none')
})

await check('use an existing install: a valid binary is checked with its documented command, saved and used', async () => {
  const { mgr, enginesDir } = makeManager()
  const dir = mkdtempSync(join(tmpRoot, 'good-'))
  const argsFile = join(dir, 'args.json')
  const good = fakeBinary(dir, 'llama-server', `require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2))); console.log('version: 6000 (abc)')`)
  const res = await mgr.adoptEngineBinary('llamacpp', good)
  assert.equal(res.ok, true, res.message)
  assert.match(res.message, /version: 6000/)
  assert.deepEqual(JSON.parse(readFileSync(argsFile, 'utf8')), ['--version'], 'llama-server --version (tools/server/README.md)')
  assert.equal(JSON.parse(readFileSync(join(enginesDir, 'engine-paths.json'), 'utf8')).llamacpp, good)
  const st = (await mgr.probe()).engines.find((s) => s.id === 'llamacpp')
  assert.equal(st.installed, 'system')
  assert.equal(st.binary, good)
  assert.equal(st.pickedByUser, true)
  // the documented check per engine
  assert.deepEqual(installed.ENGINE_CHECK_ARGS.ollama, ['-v'])
  assert.deepEqual(installed.ENGINE_CHECK_ARGS.basalt, ['--help'])
  assert.deepEqual(installed.ENGINE_CHECK_ARGS.vllm, ['--help'])
})

await check('catalog matching: the served names map to their catalog entries', () => {
  assert.equal(installed.catalogIdForServed('strata', 'Inkling-2-Mini-SQ-10', CATALOG), 'strata-inkling-2-mini-sq-10')
  assert.equal(installed.catalogIdForServed('ollama', 'qwen3:4b', CATALOG), 'ollama-qwen3-4b')
  assert.equal(installed.catalogIdForServed('ollama', 'nothing:1b', CATALOG), null)
  assert.equal(installed.ollamaTagKey('mistral:latest'), 'mistral')
})

rmSync(tmpRoot, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('ENGINES_TRUTH_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_ENGINES_TRUTH_TESTS_PASSED')
