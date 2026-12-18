#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 86 (strata-local-inventory) unit tests: Strata's installed models are
 * shown while the engine is off, and more Strata installs are found by
 * themselves.
 *
 *  (1) the inventory: `<strata> models list --installed --output json` runs
 *      through execFile (no shell) with a timeout and a bounded buffer, only
 *      when purr knows a Strata binary; the parse is defensive (a real
 *      machine's answer, kept with neutral paths in
 *      scripts/fixtures/strata-models-list.json, parses; schema_version != 1,
 *      ok false, a non-zero exit, a timeout, bad JSON or an oversized answer is no inventory -
 *      one quiet note in the engine log, never an error); the result is
 *      cached per binary path and its mtime, refreshed on the manager's
 *      existing refreshes, never polled.
 *  (2) listModels: every inventory model appears as on disk for engine
 *      strata (a catalog entry marked downloaded when catalogIdForServed
 *      matches the id, else an extra non-catalog row with the id as its
 *      label); running stays with the id the server serves; a pack Strata
 *      reports incomplete shows 'Incomplete' with the missing list in its
 *      tooltip and is never offered to start; Remove stays unavailable with
 *      the existing STRATA_NOTE; the card counts these rows.
 *  (3) detection: the install_dirs[] of a known binary's inventory are other
 *      Strata installs; each <dir>/bin/strata that is an executable file
 *      counts as found, so a second install never needs picking by hand;
 *      ~/.config/strata/settings.json 'installs' is never read.
 *  (4) the command is never run when no binary is known.
 *
 * Every engine endpoint is a node:http fake on a loopback ephemeral port and
 * every `strata` is scripts/fake-strata-cli.mjs behind a temp-HOME script:
 * no real Strata, no GPU, no network, no default port (11434 / 1234 / 8080),
 * no ~/.config/purr. All fixture paths are neutral strings or temp dirs -
 * never the owner's home path or name (check-public-tree.mjs stays green).
 *
 * Run: node scripts/test-strata-inventory.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-r86-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const FAKE_CLI = join(repoRoot, 'scripts', 'fake-strata-cli.mjs')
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

const inv = await import('../src/main/domains/setup/internal/strataInventory.ts')
const { SetupManager } = await import('../src/main/domains/setup/internal/manager.ts')
const setupPlan = await import('../src/renderer/src/setupPlan.ts')
const engineCommands = await import('../src/main/domains/setup/internal/engineCommands.ts')
const settingsMod = await import('../src/shared/settings.ts')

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

/** Strata server: /health as api-docs strata/README.md shows it, /v1/models
 *  with the loaded model only (docs/DETAILS.md). */
function strataFake({ id = 'fake-pack', loaded = true } = {}) {
  return startFake((req, res) => {
    if (req.url === '/health') return json(res, { status: 'ok', max_context: 4096, model: id, images: false, api_key: false, loaded, service: 'strata' })
    if (req.url === '/v1/models') return json(res, { object: 'list', data: [{ id, object: 'model', created: 0, owned_by: 'strata' }] })
    json(res, { error: { message: 'not found' } }, 404)
  })
}

/** The fake `strata` binary: a temp-HOME script that execs
 *  scripts/fake-strata-cli.mjs (its `models list` mode). */
function fakeStrataBinary(dir, name = 'strata') {
  mkdirSync(dir, { recursive: true })
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/sh\nexec node ${JSON.stringify(FAKE_CLI)} "$@"\n`)
  chmodSync(p, 0o755)
  return p
}

/** A `models list --installed` answer in the documented shape, with neutral
 *  paths only (never the owner's home path or name). */
function modelsFixture(models, installDirs) {
  return {
    schema_version: 1,
    ok: true,
    scope: 'local_run_configs',
    install_dir: installDirs[0] ?? '',
    install_dirs: installDirs,
    models,
    model_count: models.length,
    discovery_limit: 128,
  }
}
const fixtureModel = (id, over = {}) => ({
  id,
  name: id,
  source_config: `/strata-fake/install/terminal/strata-${id}.json`,
  component_status: 'present',
  issue_codes: [],
  missing: [],
  install_dir: '/strata-fake/install/terminal',
  ...over,
})

/** Runs fn with the fake CLI's env set; the call log collects one JSON line
 *  per invocation, so a test can prove the command ran - or never ran. */
async function withFakeStrata(mode, fn, file) {
  const callLog = join(tmpRoot, `call-log-${mode}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.jsonl`)
  const prev = {
    mode: process.env.FAKE_STRATA_MODELS_MODE,
    file: process.env.FAKE_STRATA_MODELS_FILE,
    log: process.env.FAKE_STRATA_CALL_LOG,
  }
  process.env.FAKE_STRATA_MODELS_MODE = mode
  process.env.FAKE_STRATA_CALL_LOG = callLog
  if (file !== undefined) process.env.FAKE_STRATA_MODELS_FILE = file
  try {
    return await fn(() => (existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []))
  } finally {
    if (prev.mode === undefined) delete process.env.FAKE_STRATA_MODELS_MODE
    else process.env.FAKE_STRATA_MODELS_MODE = prev.mode
    if (prev.file === undefined) delete process.env.FAKE_STRATA_MODELS_FILE
    else process.env.FAKE_STRATA_MODELS_FILE = prev.file
    if (prev.log === undefined) delete process.env.FAKE_STRATA_CALL_LOG
    else process.env.FAKE_STRATA_CALL_LOG = prev.log
    rmSync(callLog, { force: true })
  }
}

function hw(overrides = {}) {
  return {
    platform: 'linux', arch: 'x64', cpuModel: 'Test CPU', cpuCores: 8, totalRamMiB: 16384, gpus: [],
    glibc: '2.35', modelsDir: '/tmp/purr-test-models', freeDiskMiB: 100000, notes: [], ...overrides,
  }
}

/** A neutral catalog: one Strata pack whose served id is 'fake-pack'
 *  (family-model lower case), so the inventory ids can be matched or not. */
const FAKE_CATALOG = [
  {
    id: 'strata-fake-pack', engine: 'strata', label: 'Fake Pack (Strata)', sizeBytes: 1000,
    minVramMiB: 0, minRamMiB: 0, context: 4096,
    source: { kind: 'strata', family: 'fake', model: 'pack' },
  },
]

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
    catalog: () => over.catalog ?? FAKE_CATALOG,
    probePort: over.probePort ?? (async () => null),
    probeStrataSignal: async () => false,
    homeDir: over.homeDir ?? mkdtempSync(join(tmpRoot, 'home-')),
    pathEnv: over.pathEnv ?? '',
    ollamaBaseUrl: 'http://127.0.0.1:9',
    strataBaseUrl: over.strataBaseUrl ?? 'http://127.0.0.1:9',
    ...(over.detectEnv ? { detectEnv: over.detectEnv } : {}),
    engineCheckTimeoutMs: 5000,
    ...(over.strataInventoryTimeoutMs ? { strataInventoryTimeoutMs: over.strataInventoryTimeoutMs } : {}),
    ...(over.strataInventoryTtlMs !== undefined ? { strataInventoryTtlMs: over.strataInventoryTtlMs } : {}),
  })
  return { mgr, enginesDir, modelsDir, settings }
}

/** A manager whose Strata binary is the fake at <binDir>/strata (found on
 *  the injected PATH); the fixture file answers its inventory. */
function managerWithFakeBinary(binDir, file, over = {}) {
  const binary = fakeStrataBinary(binDir)
  const { mgr } = makeManager({ ...over, pathEnv: binDir })
  return { mgr, binary }
}

/* ================= (1) the inventory command and its parse ================= */

await check('(1) parse: a real machine\'s answer (scripts/fixtures, neutral paths) parses defensively', () => {
  const raw = JSON.parse(readFileSync(join(repoRoot, 'scripts/fixtures/strata-models-list.json'), 'utf8'))
  const parsed = inv.parseStrataModelsList(raw)
  assert.ok(parsed)
  assert.equal(parsed.models.length, 2)
  assert.equal(parsed.models[0].id, 'qwen4-35b-a3b-gsq-rco-iq3_s')
  assert.equal(parsed.models[0].componentStatus, 'present')
  assert.deepEqual(parsed.models[0].missing, [])
  assert.equal(parsed.installDirs.length, 2)
})

await check('(1) parse: unknown schema_version, ok false, bad shapes -> no inventory', () => {
  assert.equal(inv.parseStrataModelsList({ schema_version: 2, ok: true, models: [] }), null)
  assert.equal(inv.parseStrataModelsList({ schema_version: 1, ok: false, models: [] }), null)
  assert.equal(inv.parseStrataModelsList('not an object'), null)
  assert.equal(inv.parseStrataModelsList(null), null)
  // no models array at all: an empty inventory, not a crash
  assert.deepEqual(inv.parseStrataModelsList({ schema_version: 1, ok: true }), { models: [], installDirs: [] })
})

await check('(1) parse: a model without an id is skipped; the fields fall back safely', () => {
  const parsed = inv.parseStrataModelsList({
    schema_version: 1, ok: true,
    models: [
      { name: 'no id here' },
      { id: 'ok-pack', source_config: 42, install_dir: null },
      { id: 'ok-pack', name: 'duplicate' },
      { id: 'incomplete-pack', component_status: 'missing', missing: ['a', 5, 'b'] },
    ],
    install_dirs: ['/strata-fake/terminal', 7, ''],
  })
  assert.equal(parsed.models.length, 2)
  assert.equal(parsed.models[0].id, 'ok-pack')
  assert.equal(parsed.models[0].name, 'ok-pack', 'the name falls back to the id')
  assert.equal(parsed.models[0].sourceConfig, '')
  assert.equal(parsed.models[0].installDir, '')
  assert.equal(parsed.models[1].componentStatus, 'missing')
  assert.deepEqual(parsed.models[1].missing, ['a', 'b'])
  assert.deepEqual(parsed.installDirs, ['/strata-fake/terminal'])
})

await check('(1) run: the documented command runs through the fake, once, with the call log', async () => {
  const file = join(tmpRoot, 'fixture-two.json')
  writeFileSync(file, JSON.stringify(modelsFixture([fixtureModel('fake-pack'), fixtureModel('other-pack')], ['/strata-fake/install/terminal'])))
  const binary = fakeStrataBinary(join(tmpRoot, 'bin-run'))
  await withFakeStrata('file', async (calls) => {
    const parsed = await inv.runStrataModelsList(binary)
    assert.ok(parsed)
    assert.equal(parsed.models.length, 2)
    const log = calls()
    assert.equal(log.length, 1)
    assert.deepEqual(log[0].args, ['list', '--installed', '--output', 'json'], 'the documented args, no shell')
  }, file)
})

await check('(1) run: ok false, bad JSON, a non-zero exit and a timeout are no inventory', async () => {
  const binary = fakeStrataBinary(join(tmpRoot, 'bin-fail'))
  await withFakeStrata('not-ok', async () => {
    assert.equal(await inv.runStrataModelsList(binary), null)
  })
  await withFakeStrata('bad-json', async () => {
    assert.equal(await inv.runStrataModelsList(binary), null)
  })
  await withFakeStrata('exit1', async () => {
    assert.equal(await inv.runStrataModelsList(binary), null)
  })
  await withFakeStrata('sleep', async () => {
    const t0 = Date.now()
    assert.equal(await inv.runStrataModelsList(binary, 400), null)
    assert.ok(Date.now() - t0 < 10_000, 'the timeout killed the sleep, it did not wait it out')
  })
  // a binary that is not there is never run
  assert.equal(await inv.runStrataModelsList(join(tmpRoot, 'no-such-strata')), null)
})

await check('(1) run: the output size is bounded (maxBuffer)', async () => {
  const binary = fakeStrataBinary(join(tmpRoot, 'bin-huge'))
  await withFakeStrata('huge', async () => {
    // valid JSON, but past the 1 KB cap the test passes: the cap must refuse
    // it instead of buffering the whole answer
    assert.equal(await inv.runStrataModelsList(binary, 15_000, 1024), null)
    // the same answer parses when the cap allows it
    const ok = await inv.runStrataModelsList(binary, 15_000, inv.STRATA_MODELS_LIST_MAX_BUFFER)
    assert.ok(ok, 'the huge-but-valid answer parses within the real cap')
  })
})

/* ================= (2) listModels with the engine off ================= */

await check('(2) listModels, server off: the two inventory models are on disk (catalog + extra row)', async () => {
  const file = join(tmpRoot, 'fixture-off.json')
  writeFileSync(file, JSON.stringify(modelsFixture([fixtureModel('fake-pack'), fixtureModel('other-pack')], ['/strata-fake/install/terminal'])))
  await withFakeStrata('file', async (calls) => {
    const { mgr } = managerWithFakeBinary(join(tmpRoot, 'bin-off'), file)
    const list = await mgr.listModels()
    const cat = list.find((x) => x.id === 'strata-fake-pack')
    assert.ok(cat, 'the catalog entry whose served id the inventory names')
    assert.equal(cat.downloaded, true)
    assert.equal(cat.removable, true, 'owner 2026-12-17: a model Strata set up can be deleted (by the inspect plan)')
    assert.notEqual(cat.running, true, 'the engine is off: nothing runs')
    const extra = list.find((x) => x.id === 'strata:other-pack')
    assert.ok(extra, 'the pack outside the catalog is an extra row')
    assert.equal(extra.label, 'other-pack', 'the id is its label')
    assert.equal(extra.downloaded, true)
    assert.equal(extra.custom, true)
    assert.equal(extra.removable, true)
    const onDisk = list.filter((m) => m.engine === 'strata' && m.downloaded)
    assert.equal(onDisk.length, 2, 'the card\'s "2 models on disk"')
    // the renderer rules: the catalog row can be used, the extra Strata row
    // cannot be launched by name and has no Remove
    assert.deepEqual(setupPlan.modelActions('strata', cat), ['start', 'delete'])
    assert.deepEqual(setupPlan.modelActions('strata', extra), ['start', 'delete'], 'owner 2026-12-17: a model Strata set up starts by its run config')
    assert.equal(calls().length, 1, 'the inventory command ran once for this refresh')
  }, file)
})

await check('(2) listModels, fake server serving one id: that row is Running, the rest stay on disk', async () => {
  const file = join(tmpRoot, 'fixture-serving.json')
  writeFileSync(file, JSON.stringify(modelsFixture([fixtureModel('fake-pack'), fixtureModel('other-pack')], ['/strata-fake/install/terminal'])))
  const strata = await strataFake({ id: 'other-pack', loaded: true })
  await withFakeStrata('file', async () => {
    const { mgr } = managerWithFakeBinary(join(tmpRoot, 'bin-serving'), file, {
      strataBaseUrl: strata.url,
      probePort: async (u) => (u === strata.url ? 'openai' : null),
    })
    try {
      const list = await mgr.listModels()
      const serving = list.filter((x) => x.id === 'strata:other-pack')
      assert.equal(serving.length, 1, 'the served pack is listed once, not twice')
      assert.equal(serving[0].running, true)
      const cat = list.find((x) => x.id === 'strata-fake-pack')
      assert.equal(cat.downloaded, true, 'still on disk from the inventory')
      assert.notEqual(cat.running, true, 'running stays with the id the server serves')
    } finally {
      await strata.close()
    }
  }, file)
})

await check('(2) listModels: component_status other than present -> Incomplete, missing in the tooltip, never offered to start', async () => {
  const file = join(tmpRoot, 'fixture-incomplete.json')
  writeFileSync(file, JSON.stringify(modelsFixture([
    fixtureModel('fake-pack', { component_status: 'missing', missing: ['tokenizer.json'] }),
    fixtureModel('other-pack', { component_status: 'partial', missing: [] }),
  ], ['/strata-fake/install/terminal'])))
  await withFakeStrata('file', async () => {
    const { mgr } = managerWithFakeBinary(join(tmpRoot, 'bin-incomplete'), file)
    const list = await mgr.listModels()
    const cat = list.find((x) => x.id === 'strata-fake-pack')
    assert.equal(cat.incomplete, true)
    assert.deepEqual(cat.missingComponents, ['tokenizer.json'])
    assert.equal(setupPlan.incompleteTip(cat), 'Strata reports these files missing: tokenizer.json')
    assert.deepEqual(setupPlan.modelActions('strata', cat), ['delete'], 'an incomplete pack is never offered to start (Delete stays)')
    const extra = list.find((x) => x.id === 'strata:other-pack')
    assert.equal(extra.incomplete, true)
    assert.deepEqual(extra.missingComponents ?? [], [])
    assert.equal(setupPlan.incompleteTip(extra), 'Strata reports this pack incomplete.')
    assert.deepEqual(setupPlan.modelActions('strata', extra), ['delete'])
    // the pure rule: an incomplete row of any engine gets no start
    assert.deepEqual(setupPlan.modelActions('llamacpp', { downloaded: true, incomplete: true }), [])
    assert.deepEqual(setupPlan.modelActions('llamacpp', { downloaded: true }), ['start'])
  }, file)
})

await check('(2) listModels: the served pack merges its inventory state (running + incomplete on one row)', async () => {
  const file = join(tmpRoot, 'fixture-serving-incomplete.json')
  writeFileSync(file, JSON.stringify(modelsFixture([
    fixtureModel('fake-pack'),
    fixtureModel('other-pack', { component_status: 'missing', missing: ['engine.bin'] }),
  ], ['/strata-fake/install/terminal'])))
  const strata = await strataFake({ id: 'other-pack', loaded: true })
  await withFakeStrata('file', async () => {
    const { mgr } = managerWithFakeBinary(join(tmpRoot, 'bin-serving-inc'), file, {
      strataBaseUrl: strata.url,
      probePort: async (u) => (u === strata.url ? 'openai' : null),
    })
    try {
      const list = await mgr.listModels()
      const row = list.find((x) => x.id === 'strata:other-pack')
      assert.equal(row.running, true, 'the server serves it now')
      assert.equal(row.incomplete, true, 'and Strata reports its files incomplete')
      assert.deepEqual(row.missingComponents, ['engine.bin'])
    } finally {
      await strata.close()
    }
  }, file)
})

await check('(2) listModels: ok false / bad JSON / timeout -> no inventory, a quiet note in the engine log, no error', async () => {
  for (const mode of ['not-ok', 'bad-json', 'exit1']) {
    const { mgr } = managerWithFakeBinary(join(tmpRoot, `bin-${mode}`), undefined)
    await withFakeStrata(mode, async () => {
      const list = await mgr.listModels()
      assert.equal(list.filter((m) => m.engine === 'strata' && m.downloaded).length, 0, 'no inventory: nothing extra is on disk')
      assert.ok(mgr.engineLog('strata').some((l) => l.includes('did not answer')), `a quiet note in the engine log (${mode})`)
    })
  }
  // a timeout is a quiet note too, with a short injected timeout
  const { mgr } = managerWithFakeBinary(join(tmpRoot, 'bin-timeout'), undefined, { strataInventoryTimeoutMs: 400 })
  await withFakeStrata('sleep', async () => {
    await mgr.listModels()
    assert.ok(mgr.engineLog('strata').some((l) => l.includes('did not answer')), 'the timeout note')
  })
})

await check('(2) listModels: the result is cached per binary path and its mtime; a changed binary refreshes it', async () => {
  const file = join(tmpRoot, 'fixture-cache.json')
  writeFileSync(file, JSON.stringify(modelsFixture([fixtureModel('fake-pack')], ['/strata-fake/install/terminal'])))
  await withFakeStrata('file', async (calls) => {
    const { mgr, binary } = managerWithFakeBinary(join(tmpRoot, 'bin-cache'), file)
    await mgr.listModels()
    await mgr.listModels()
    assert.equal(calls().length, 1, 'the same binary with the same mtime: no second run')
    utimesSync(binary, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    await mgr.listModels()
    assert.equal(calls().length, 2, 'the mtime changed: the refresh asks again')
  }, file)
})

await check('(2) review: a model set up later shows after the TTL, without a new binary', async () => {
  const file = join(tmpRoot, 'fixture-ttl.json')
  writeFileSync(file, JSON.stringify(modelsFixture([fixtureModel('first-pack')], [])))
  await withFakeStrata('file', async (calls) => {
    const { mgr } = managerWithFakeBinary(join(tmpRoot, 'bin-ttl'), file, { strataInventoryTtlMs: 0 })
    const before = await mgr.listModels()
    assert.ok(before.some((m) => m.id === 'strata:first-pack'))
    writeFileSync(file, JSON.stringify(modelsFixture([fixtureModel('first-pack'), fixtureModel('later-pack')], [])))
    const after = await mgr.listModels()
    assert.equal(calls().length, 2, 'the expired answer is asked again')
    assert.ok(after.some((m) => m.id === 'strata:later-pack'), 'the model set up later is listed')
  }, file)
})

await check('(2) review: a one-off failure does not hide the models until purr restarts', async () => {
  const file = join(tmpRoot, 'fixture-recover.json')
  writeFileSync(file, '{ not json')
  await withFakeStrata('file', async (calls) => {
    const { mgr } = managerWithFakeBinary(join(tmpRoot, 'bin-recover'), file, { strataInventoryTtlMs: 0 })
    const broken = await mgr.listModels()
    assert.equal(broken.filter((m) => m.engine === 'strata' && m.downloaded).length, 0)
    writeFileSync(file, JSON.stringify(modelsFixture([fixtureModel('back-pack')], [])))
    const fixed = await mgr.listModels()
    assert.equal(calls().length, 2)
    assert.ok(fixed.some((m) => m.id === 'strata:back-pack'), 'the next refresh after the TTL lists it')
  }, file)
})

/* ================= owner 2026-12-17: deleting a model Strata set up ================= */

const comp = (name, path, kind = 'file') => ({ name, kind, path })
const modelParts = (root, own) => ({
  sourceConfig: `${root}/install/strata-${own}.json`,
  components: [
    comp('engine', `${root}/components/engine/strata`),
    comp('vision/exe', `${root}/components/engine/strata-vision`),
    comp('gpu_driver_probe', 'nvidia-smi', 'external_tool'),
    comp('pack', `${root}/data/packs/${own}`, 'directory'),
    comp('tokenizer/vocab.json', `${root}/data/packs/${own}/tokenizer/vocab.json`),
    comp('native', `${root}/prep/${own}.gguf`),
    comp('vision/model', `${root}/prep/${own}.gguf`),
    comp('ple-gguf', `${root}/prep/shared-ple.gguf`),
    comp('expert-profile', `${root}/prep/shared-profile.bin`),
    comp('vision/mmproj', `${root}/prep/shared-mmproj.gguf`),
  ],
})

await check('delete plan: only the files no other model uses, once each, never engine parts', () => {
  const root = '/srv/strata-fake'
  const all = new Map([['a', modelParts(root, 'model-a')], ['b', modelParts(root, 'model-b')]])
  const plan = inv.strataDeletePlan('a', all, { home: '/home/someone', installDirs: [`${root}/install`] })
  assert.equal(plan.refused, undefined)
  const gone = plan.remove.map((r) => r.path).sort()
  assert.deepEqual(gone, [`${root}/data/packs/model-a`, `${root}/install/strata-model-a.json`, `${root}/prep/model-a.gguf`].sort())
  assert.ok(!gone.some((p) => p.includes('components')), 'no engine part')
  assert.deepEqual(plan.keep.map((k) => k.path).sort(), [`${root}/prep/shared-mmproj.gguf`, `${root}/prep/shared-ple.gguf`, `${root}/prep/shared-profile.bin`])
  assert.ok(plan.keep.every((k) => k.usedBy.includes('b')))
})

await check('delete plan: a model of another install that uses the same files keeps them', () => {
  const root = '/srv/strata-fake'
  const older = modelParts(root, 'model-a')
  older.sourceConfig = `${root}/older-install/strata-model-a.json`
  const all = new Map([['new::a', modelParts(root, 'model-a')], ['old::a', older]])
  const plan = inv.strataDeletePlan('new::a', all, { home: '/home/someone', installDirs: [] })
  assert.deepEqual(plan.remove.map((r) => r.path), [`${root}/install/strata-model-a.json`], 'only the run config goes')
})

await check('delete plan: a part purr does not know (another platform or version) stops the delete', () => {
  const root = '/srv/strata-fake'
  const a = modelParts(root, 'model-a')
  a.components.push(comp('metal/kernels', `${root}/prep/model-a.metallib`))
  const plan = inv.strataDeletePlan('a', new Map([['a', a]]), { home: '/home/someone', installDirs: [] })
  assert.ok(plan.refused && plan.refused.includes('metal/kernels'))
  assert.equal(plan.remove.length, 0)
})

await check('delete plan: Windows paths follow Windows rules (case, backslashes), the home folder is never deleted', () => {
  const root = 'C:\\Strata'
  const a = {
    sourceConfig: 'C:\\Strata\\install\\strata-model-a.json',
    components: [
      comp('pack', 'C:\\Strata\\data\\packs\\model-a', 'directory'),
      comp('tokenizer/vocab.json', 'c:\\strata\\DATA\\packs\\model-a\\tokenizer\\vocab.json'),
      comp('native', 'C:\\Strata\\prep\\model-a.gguf'),
      comp('ple-gguf', 'C:\\Strata\\prep\\Shared.gguf'),
      comp('expert-profile', 'C:\\Users\\someone', 'directory'),
    ],
  }
  const b = { sourceConfig: 'C:\\Strata\\install\\strata-model-b.json', components: [comp('ple-gguf', 'c:\\strata\\prep\\shared.gguf')] }
  const plan = inv.strataDeletePlan('a', new Map([['a', a], ['b', b]]), { home: 'C:\\Users\\someone', installDirs: ['C:\\Strata\\install'] })
  const gone = plan.remove.map((r) => r.path)
  assert.ok(gone.includes('C:\\Strata\\data\\packs\\model-a'))
  assert.ok(!gone.some((p) => /tokenizer/.test(p)), 'a file inside the pack goes with the pack')
  assert.ok(!gone.some((p) => /Shared\.gguf/i.test(p)), 'the same file in another case is shared')
  assert.ok(!gone.includes('C:\\Users\\someone'), 'never the home folder')
  void root
})

await check('inspect parse: schema 1 only, Windows absolute paths accepted, relative paths dropped', () => {
  assert.equal(inv.parseStrataInspect({ schema_version: 2, ok: true, components: {} }), null)
  const r = inv.parseStrataInspect({ schema_version: 1, ok: true, components: { source_config: 'C:\\S\\x.json', components: [comp('pack', 'C:\\S\\p', 'directory'), comp('native', 'relative.gguf')] } })
  assert.deepEqual(r.components.map((c) => c.name), ['pack'])
})

/* ================= owner 2026-12-17: starting a model Strata set up ================= */

await check('serve: strata serve --config <file> on 127.0.0.1 and the given port', () => {
  const cmd = engineCommands.strataServeCommand('/strata-fake/bin/strata', { config: '/strata-fake/strata-m.json', port: 8123 })
  assert.equal(cmd.binary, '/strata-fake/bin/strata')
  assert.deepEqual(cmd.args, ['serve', '--config', '/strata-fake/strata-m.json', '--host', '127.0.0.1', '--port', '8123'])
})

await check('STRATA_PYTHON: the install\'s .venv when it has no private runtime, through a symlinked binary too; never over the user\'s own', () => {
  const root = mkdtempSync(join(tmpRoot, 'pyenv-'))
  const install = join(root, 'terminal')
  mkdirSync(join(install, 'bin'), { recursive: true })
  mkdirSync(join(install, '.venv', 'bin'), { recursive: true })
  writeFileSync(join(install, 'bin', 'strata'), '#!/bin/sh\n')
  writeFileSync(join(install, '.venv', 'bin', 'python'), '')
  const venv = join(install, '.venv', 'bin', 'python')
  assert.deepEqual(engineCommands.strataPythonEnv(join(install, 'bin', 'strata'), {}, 'linux'), { STRATA_PYTHON: venv })
  // ~/.local/bin/strata -> <install>/bin/strata
  mkdirSync(join(root, 'local-bin'))
  symlinkSync(join(install, 'bin', 'strata'), join(root, 'local-bin', 'strata'))
  assert.deepEqual(engineCommands.strataPythonEnv(join(root, 'local-bin', 'strata'), {}, 'linux'), { STRATA_PYTHON: venv }, 'the link is followed')
  assert.deepEqual(engineCommands.strataPythonEnv(join(install, 'bin', 'strata'), { STRATA_PYTHON: '/mine/python' }, 'linux'), {}, 'the user\'s own STRATA_PYTHON wins')
  mkdirSync(join(install, 'python', 'bin'), { recursive: true })
  writeFileSync(join(install, 'python', 'bin', 'python3'), '')
  assert.deepEqual(engineCommands.strataPythonEnv(join(install, 'bin', 'strata'), {}, 'linux'), {}, 'a release\'s private runtime is left to the script')
})

await check('run config copy: the owner\'s changes in purr\'s copy, Strata\'s file untouched; no change = the original', () => {
  const dir = mkdtempSync(join(tmpRoot, 'rc-'))
  const src = join(dir, 'strata-m.json')
  const original = { exe: 'component:x', args: ['--pack', '/p', '--kv', 'int8', '--max-context', '262144', '--spec', '2'], qwen4_mtp: '/mtp', qwen4_mtp_mode: 'auto', qwen4_mtp_spec: 3, drafting: 'off' }
  writeFileSync(src, JSON.stringify(original))
  const before = readFileSync(src, 'utf8')
  assert.equal(inv.strataRunConfigWithOverrides(src, {}, join(dir, 'out'), 'm'), src)
  const copy = inv.strataRunConfigWithOverrides(src, { context: '64k', kv: 'q4_0', spec: '2', mtp: 'on' }, join(dir, 'out'), 'm')
  assert.notEqual(copy, src)
  assert.equal(readFileSync(src, 'utf8'), before, 'Strata\'s file is never edited')
  const c = JSON.parse(readFileSync(copy, 'utf8'))
  assert.equal(c.args[c.args.indexOf('--max-context') + 1], '65536')
  assert.equal(c.args[c.args.indexOf('--kv') + 1], 'q4_0')
  assert.equal(c.qwen4_mtp_mode, 'on')
  assert.equal(c.qwen4_mtp_spec, 2)
  assert.equal(c.exe, 'component:x', 'every other key stays')
  const off = JSON.parse(readFileSync(inv.strataRunConfigWithOverrides(src, { mtp: 'off' }, join(dir, 'out2'), 'm'), 'utf8'))
  assert.equal(off.qwen4_mtp, undefined, 'MTP off drops the sidecar path (docs/SETTINGS.md: no path = off)')
  const view = inv.readStrataRunConfig(copy)
  assert.deepEqual({ context: view.context, kv: view.kv, mtp: view.mtp, spec: view.spec }, { context: 65536, kv: 'q4_0', mtp: 'on', spec: 2 })
  assert.equal('drafting' in view, false, 'the config\'s drafting key (another drafter) is not shown')
})

await check('engineDefaultModel: known engines and non-empty ids only', () => {
  assert.deepEqual(settingsMod.normalizeSettings({}).engineDefaultModel, {})
  assert.deepEqual(settingsMod.normalizeSettings({ engineDefaultModel: { strata: 'strata:m', nvidia: 'x', ollama: '', llamacpp: 3 } }).engineDefaultModel, { strata: 'strata:m' })
})

await check('(4) the inventory command is never run when no Strata binary is known', async () => {
  await withFakeStrata('file', async (calls) => {
    const { mgr } = makeManager({}) // empty PATH, empty temp home, nothing picked
    const list = await mgr.listModels()
    assert.equal(list.filter((m) => m.engine === 'strata' && m.downloaded).length, 0)
    assert.equal(calls().length, 0, 'no binary known: the fake was never exec\'d')
    const statuses = await mgr.probe()
    assert.equal(calls().length, 0, 'detection does not run it either')
    assert.equal(statuses.engines.find((s) => s.id === 'strata').installed, 'none')
  }, join(tmpRoot, 'fixture-never.json'))
})

/* ================= (3) detection: more installs found by themselves ================= */

await check('(3) detection: a <dir>/bin/strata of an install_dir counts as found; the settings.json installs field is never read', async () => {
  const home = mkdtempSync(join(tmpRoot, 'home-detect-'))
  const binDir = join(home, '.local', 'bin')
  const primary = fakeStrataBinary(binDir)
  const instA = join(tmpRoot, 'installA', 'terminal')
  const instB = join(tmpRoot, 'installB', 'terminal')
  mkdirSync(instA, { recursive: true })
  const sibling = fakeStrataBinary(join(instB, 'bin'))
  // the stale, undocumented field of a real machine: purr must ignore it
  const staleDir = join(tmpRoot, 'stale-install', 'terminal')
  fakeStrataBinary(join(staleDir, 'bin'))
  mkdirSync(join(home, '.config', 'strata'), { recursive: true })
  writeFileSync(join(home, '.config', 'strata', 'settings.json'), JSON.stringify({ installs: [{ path: staleDir }] }))
  const file = join(tmpRoot, 'fixture-detect.json')
  writeFileSync(file, JSON.stringify(modelsFixture([fixtureModel('fake-pack')], [instA, instB])))

  await withFakeStrata('file', async (calls) => {
    const { mgr } = makeManager({ homeDir: home, pathEnv: '' })
    // the app's refresh runs listModels, which is what populates the
    // inventory cache detection reads (detection never spawns the command)
    await mgr.listModels()
    // the known binary (the documented ~/.local/bin location) stays the one
    // detection reports, even though a sibling install exists
    let st = (await mgr.probe()).engines.find((s) => s.id === 'strata')
    assert.equal(st.installed, 'system')
    assert.equal(st.binary, primary)
    assert.notEqual(st.binary, join(staleDir, 'bin', 'strata'), 'settings.json "installs" is not a source of binaries')
    assert.ok(calls().length >= 1, 'the known binary\'s inventory ran on the models refresh')
    // the primary install goes away: the second install is found by itself,
    // no picking by hand
    rmSync(primary)
    await mgr.listModels()
    st = (await mgr.probe()).engines.find((s) => s.id === 'strata')
    assert.equal(st.installed, 'system')
    assert.equal(st.binary, sibling)
    assert.notEqual(st.binary, join(staleDir, 'bin', 'strata'))
    assert.equal(st.pickedByUser, undefined, 'found by itself, not picked')
  }, file)
})

rmSync(tmpRoot, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('STRATA_INVENTORY_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_STRATA_INVENTORY_TESTS_PASSED')