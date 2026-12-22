import { checkpointFixture } from './checkpoint-fixture.mjs'
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 87 (owner-batch-2). One test per owner item, all fakes, temp dirs,
 * loopback ports only; no real engine, no real network, never ~/.config/purr.
 *   1. Strata Stop across purr sessions: the served.json record (pure
 *      module), the cross-session stop with a real Node child listening with
 *      'serve' and the config path in its argv, dead/foreign pids, the
 *      Windows health path with an injected platform, detect marking
 *      startedByPurr, the record written on the launch start path, the
 *      serve path's write pinned as a source check, and the renderer's
 *      false-stop toast (source check).
 *   3. The 'Try an example prompt' link is gone (source checks; the pure
 *      rules of item 2 live in scripts/test-ux-fixes.mjs, the file the row
 *      names for them).
 *   4. The cut_write retry (raiseWriteTokens) sends reasoning 'off' and the
 *      raised max_tokens: a loopback fake captures the retry's body.
 *   5. The cut-off wording: 'cut off' only for finish_reason 'length'; the
 *      'stop' without a complete write gets its own message (pure turn.ts
 *      functions plus the loop path with the fake).
 *   6. HTML preview: the pure tab helper, resolveOpenDefault accepting
 *      .html and still refusing other types, renderer source checks.
 *   7. Explorer Delete: trashExplorerPath refusals (injected trash), a
 *      file, a folder, the protected folders, the hidden test mode, the
 *      tabs-under-path pure helper, IPC/preload/contract source checks.
 *   8. The tab bar wheel: the pure delta helper + source checks.
 *   9. The agent loop: (a) the read-only nudge at 10/20/30, (b) the
 *      'Already shown above' dedup, (c) the identical-call guard at 4,
 *      (d) the step-limit final answer marked partial, the old error only
 *      without text.
 * Run: node scripts/test-owner-batch-2.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row87-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'
process.env.PURR_TEST_STREAM_TIMEOUTS = '10000,10000'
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

const store = await import('../src/main/domains/memory/internal/store.ts')
const loop = await import('../src/main/domains/agent-runtime/internal/loop.ts')
const turn = await import('../src/main/domains/agent-runtime/internal/turn.ts')
const { SMALLER_EDITS_SYSTEM_MESSAGE } = await import('../src/main/lib/jsonRepair.ts')
const { modelKey } = await import('../src/shared/modelConfig.ts')
const { IdenticalCallGuard } = await import('../src/main/domains/safety/internal/guards.ts')
const rec = await import('../src/main/domains/setup/internal/strataServedRecord.ts')
const ux = await import('../src/shared/uxFixes.ts')
const { SetupManager } = await import('../src/main/domains/setup/internal/manager.ts')
const explorer = await import('../src/main/domains/documents/internal/explorer.ts')
const layoutUx = await import('../src/shared/layoutUx.ts')
const agentView = await import('../src/renderer/src/agentView.ts').catch(() => null)

/* ---------------- shared helpers ---------------- */

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })
}

async function portAnswers(url, timeoutMs = 2500) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url)
      return r
    } catch {
      await sleep(100)
    }
  }
  return null
}

const sseHead = (res) => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
const dataLine = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const tok = (t) => dataLine({ choices: [{ index: 0, delta: { content: t } }] })
function endWith(res, reason) {
  res.write(dataLine({ choices: [{ index: 0, delta: {}, finish_reason: reason }] }))
  res.end('data: [DONE]\n\n')
}
function reply(res, text, reason = 'stop') {
  sseHead(res)
  res.write(tok(text))
  endWith(res, reason)
}

/** A loopback OpenAI-compatible fake. handler(res, body, n) serves each
    POST /v1/chat/completions (n = 1-based request count); /v1/models answers
    one model. Every body is recorded. */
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
        const parsed = JSON.parse(body)
        if (parsed.messages?.[0]?.content?.startsWith('Write a coding checkpoint')) { reply(res, checkpointFixture('Condensed run checkpoint.')); return }
        requests.push(parsed)
        handler(res, parsed, requests.length)
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, requests, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections?.(); server.close() } }
}

const dataFile = join(userDataDir, 'purr-data.json')
let sessionN = 0

/** One agent run against the fake; resolves with every event. */
async function runAgent(fake, { prompt = 'work on it', extraSettings = {}, sessionOverrides = {}, waitMs = 30000 } = {}) {
  const session = { id: `s87-${++sessionN}`, title: 't', messages: [], files: [], workFolder: null, ...sessionOverrides }
  writeFileSync(dataFile, JSON.stringify({
    version: store.SCHEMA_VERSION, sessions: [session], currentId: session.id, projects: [],
    settings: { endpoints: [{ id: 'fake-ep', kind: 'openai', baseUrl: fake.url, label: 'Fake engine' }], permMode: 'bypass', ...extraSettings },
    selectedProvider: 'fake-ep', selectedModel: 'fake',
  }))
  await store.loadState()
  return new Promise((resolve, reject) => {
    const evs = []
    const timer = setTimeout(() => reject(new Error(`the run did not end in ${waitMs} ms: ${JSON.stringify(evs.map((e) => e.kind))}`)), waitMs)
    loop.startAgentRun({ sessionId: session.id, prompt, filePaths: [] }, (ev) => {
      evs.push(ev)
      if (ev.kind === 'done' || (ev.kind === 'error' && ev.fatal)) { clearTimeout(timer); resolve(evs) }
    })
  })
}

/** The observation the model saw after call k (requests[k].messages last). */
const obsAfter = (requests, k) => String(requests[k]?.messages?.at(-1)?.content ?? '')

/* ---------------- item 1: the served.json record, pure ---------------- */

await check('87/1 record: written, read back, removed; a corrupt or foreign file is null', () => {
  const dir = mkdtempSync(join(tmpRoot, 'rec-'))
  assert.equal(rec.servedRecordPath(dir), join(dir, 'strata', 'served.json'))
  assert.equal(rec.readServedRecord(dir), null, 'a missing record reads as null')
  const r = { kind: 'serve', pid: 4242, port: 8123, config: '/tmp/run-config.json', binary: '/opt/strata', startedAt: '2026-12-17T00:00:00.000Z' }
  rec.writeServedRecord(dir, r)
  assert.deepEqual(rec.readServedRecord(dir), r)
  // the defensive parse: broken JSON, a wrong kind, a bad pid, a bad port
  writeFileSync(rec.servedRecordPath(dir), '{not json', 'utf8')
  assert.equal(rec.readServedRecord(dir), null)
  writeFileSync(rec.servedRecordPath(dir), JSON.stringify({ kind: 'fly', pid: 1, port: 2 }), 'utf8')
  assert.equal(rec.readServedRecord(dir), null)
  writeFileSync(rec.servedRecordPath(dir), JSON.stringify({ kind: 'serve', pid: 0, port: 2 }), 'utf8')
  assert.equal(rec.readServedRecord(dir), null)
  writeFileSync(rec.servedRecordPath(dir), JSON.stringify({ kind: 'serve', pid: 1, port: 70000 }), 'utf8')
  assert.equal(rec.readServedRecord(dir), null)
  rec.writeServedRecord(dir, r)
  rec.clearServedRecord(dir)
  assert.equal(rec.readServedRecord(dir), null)
  assert.equal(rec.readServedRecord(dir), null, 'clearing twice is fine')
  rmSync(dir, { recursive: true, force: true })
})

await check('87/1 identity: serve needs pid alive + cmdline + health; launch needs only the health proof', async () => {
  const r = { kind: 'serve', pid: 100, port: 8080, config: '/tmp/cfg.json', binary: null, startedAt: '' }
  const deps = (over) => ({
    platform: 'linux',
    pidAlive: () => true,
    cmdline: () => `strata serve --config /tmp/cfg.json --port 8080`,
    healthIsStrata: async () => true,
    ...over,
  })
  assert.equal(await rec.servedRecordIsOurs(r, deps({})), true)
  // a dead pid: never ours, whatever else says
  assert.equal(await rec.servedRecordIsOurs(r, deps({ pidAlive: () => false })), false)
  // a recycled pid: the cmdline is a foreign process
  assert.equal(await rec.servedRecordIsOurs(r, deps({ cmdline: () => `python3 /usr/bin/other-app --config /tmp/cfg.json` })), false)
  // the config path must appear in the cmdline when the record names one
  assert.equal(await rec.servedRecordIsOurs(r, deps({ cmdline: () => 'strata serve --config /elsewhere.json' })), false)
  // the port must answer as Strata
  assert.equal(await rec.servedRecordIsOurs(r, deps({ healthIsStrata: async () => false })), false)
  // Windows: no cmdline check, the port must answer (the row's rule)
  const winDeps = deps({ platform: 'win32', cmdline: () => { throw new Error('cmdline must not be consulted on win32') } })
  assert.equal(await rec.servedRecordIsOurs(r, winDeps), true)
  assert.equal(await rec.servedRecordIsOurs(r, deps({ platform: 'win32', healthIsStrata: async () => false })), false)
  // launch: the CLI child exits by design; the record's existence plus the
  // health proof is the whole check (QUESTIONS.md of this run)
  const l = { kind: 'launch', pid: 100, port: 8080, config: null, binary: null, startedAt: '' }
  assert.equal(await rec.servedRecordIsOurs(l, deps({ pidAlive: () => false, healthIsStrata: async () => true })), true)
  assert.equal(await rec.servedRecordIsOurs(l, deps({ healthIsStrata: async () => false })), false)
})

await check('87/1 stop serve: SIGTERM, the wait for the port, SIGKILL only if it stays open', async () => {
  const r = { kind: 'serve', pid: 100, port: 8080, config: null, binary: null, startedAt: '' }
  // the port closes right after the SIGTERM: no SIGKILL
  {
    const signals = []
    let calls = 0
    const stopped = await rec.stopServedStrataServe(r, {
      killTree: (pid, signal) => { signals.push(signal); return true },
      portOpen: async () => { calls += 1; return calls <= 1 },
      waitMs: 2000,
      pollMs: 5,
    })
    assert.equal(stopped, true)
    assert.deepEqual(signals, ['SIGTERM'])
  }
  // the port stays open: SIGTERM, the wait, then SIGKILL; still open -> false
  {
    const signals = []
    const stopped = await rec.stopServedStrataServe(r, {
      killTree: (pid, signal) => { signals.push(signal); return true },
      portOpen: async () => true,
      waitMs: 20,
      pollMs: 5,
    })
    assert.equal(stopped, false, 'a port that stays open after the SIGKILL is a failed stop')
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
  }
  // portOpen throwing reads as closed
  {
    const signals = []
    const stopped = await rec.stopServedStrataServe(r, {
      killTree: (pid, signal) => { signals.push(signal); return true },
      portOpen: async () => { throw new Error('ECONNREFUSED') },
      waitMs: 100,
      pollMs: 5,
    })
    assert.equal(stopped, true)
    assert.deepEqual(signals, ['SIGTERM'])
  }
})

/* ---------------- item 1: the manager, cross-session stop ---------------- */

/** A fake `strata serve` child: listens on --port, answers /health with
    "service": "strata" (the row's test design: a Node child that listens on
    a port with 'serve' and the config path in its argv). */
const FAKE_SERVE = join(tmpRoot, 'fake-serve.mjs')
writeFileSync(FAKE_SERVE, [
  "import { createServer } from 'node:http'",
  'const args = process.argv.slice(2)',
  "const get = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null }",
  'const port = Number(get("--port"))',
  'const config = get("--config")',
  'createServer((req, res) => {',
  '  if (req.url === "/health") {',
  '    res.writeHead(200, { "content-type": "application/json" })',
  '    res.end(JSON.stringify({ service: "strata", config }))',
  '    return',
  '  }',
  '  if (req.url === "/v1/models") {',
  '    res.writeHead(200, { "content-type": "application/json" })',
  '    res.end(JSON.stringify({ object: "list", data: [{ id: "fx/SQ-1", object: "model" }] }))',
  '    return',
  '  }',
  '  res.writeHead(404)',
  '  res.end()',
  '}).listen(port, "127.0.0.1")',
].join('\n'))

const spawned = []
async function spawnFakeServe(port, config) {
  const child = spawn(process.execPath, [FAKE_SERVE, '--port', String(port), 'serve', '--config', config], { stdio: 'ignore' })
  spawned.push(child)
  return child
}

function baseSettings() {
  return {
    endpoints: [],
    defaultModel: null,
    contextReserveTokens: 1024,
    speedDivisor: 4,
    confirmDestructive: true,
    maxSteps: 12,
    systemPrompt: 'x',
    fetchUrls: true,
    modelConfigs: [],
    searchEndpoint: '',
    setupDismissed: false,
    modelsDir: null,
    keepEnginesRunning: false,
    hfToken: '',
  }
}

function hw() {
  return {
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'Test CPU',
    cpuCores: 8,
    totalRamMiB: 16384,
    gpus: [],
    glibc: '2.35',
    modelsDir: '/tmp/purr-test-models',
    freeDiskMiB: 100000,
    notes: [],
  }
}

function makeManager(overrides = {}) {
  const settings = overrides.settings ?? baseSettings()
  const progress = { events: [] }
  const deps = {
    enginesDir: overrides.enginesDir ?? mkdtempSync(join(tmpRoot, 'mgr-engines-')),
    modelsDir: overrides.modelsDir ?? (() => mkdtempSync(join(tmpRoot, 'mgr-models-'))),
    getSettings: () => settings,
    setSettings: (next) => {
      settings.endpoints = next.endpoints
      settings.defaultModel = next.defaultModel
      settings.hfToken = next.hfToken
      return settings
    },
    sendProgress: (p) => progress.events.push(p),
    hardware: overrides.hardware ?? (async () => hw()),
    probePort: overrides.probePort ?? (async () => null),
    catalog: overrides.catalog ?? (() => []),
    ...(overrides.buildCommand ? { buildCommand: overrides.buildCommand } : {}),
    ...(overrides.portInUse ? { portInUse: overrides.portInUse } : {}),
    ...(overrides.strataPort !== undefined ? { strataPort: overrides.strataPort } : {}),
    // detection never touches the real machine: a temp home + an empty PATH
    // unless the test injects its own (the start-path test injects the fake
    // ~/.local/bin/strata install)
    homeDir: overrides.homeDir ?? mkdtempSync(join(tmpRoot, 'mgr-home-')),
    pathEnv: overrides.pathEnv ?? mkdtempSync(join(tmpRoot, 'mgr-path-')),
    ...(overrides.strataPidAlive ? { strataPidAlive: overrides.strataPidAlive } : {}),
    ...(overrides.strataCmdline ? { strataCmdline: overrides.strataCmdline } : {}),
    ...(overrides.strataHealthIsStrata ? { strataHealthIsStrata: overrides.strataHealthIsStrata } : {}),
    ...(overrides.strataKillTree ? { strataKillTree: overrides.strataKillTree } : {}),
    ...(overrides.strataKillWaitMs !== undefined ? { strataKillWaitMs: overrides.strataKillWaitMs } : {}),
    ...(overrides.strataPlatform ? { strataPlatform: overrides.strataPlatform } : {}),
    ...(overrides.strataStopRunner ? { strataStopRunner: overrides.strataStopRunner } : {}),
  }
  const mgr = new SetupManager(deps)
  return { mgr, settings, progress, deps }
}

async function waitForPhase(progress, taskId, phase, timeoutMs = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const hit = progress.events.find((e) => e.taskId === taskId && e.phase === phase)
    if (hit) return hit
    await sleep(25)
  }
  const seen = progress.events.filter((e) => e.taskId === taskId).map((e) => e.phase).join(',')
  throw new Error(`no '${phase}' phase for ${taskId} within ${timeoutMs}ms (saw: ${seen})`)
}

await check('87/1 stop across sessions: a valid serve record stops the real child and is removed', async () => {
  const enginesDir = mkdtempSync(join(tmpRoot, 'mgr-x1-'))
  const config = join(tmpRoot, 'run-config-1.json')
  writeFileSync(config, '{}')
  const port = await freePort()
  const child = await spawnFakeServe(port, config)
  assert.ok(await portAnswers(`http://127.0.0.1:${port}/health`), 'the fake serve child never came up')
  rec.writeServedRecord(enginesDir, { kind: 'serve', pid: child.pid, port, config, binary: null, startedAt: new Date().toISOString() })
  const { mgr } = makeManager({ enginesDir })
  try {
    // the defaults do the checks: /proc cmdline (this is Linux), the real
    // process.kill(pid, 0), the real /health probe, the real killTree
    assert.equal(await mgr.stop('strata'), true)
    assert.equal(await portAnswers(`http://127.0.0.1:${port}/health`, 4000), null, 'the child survived the stop')
    assert.equal(rec.readServedRecord(enginesDir), null, 'a successful stop removes the record')
  } finally {
    mgr.stopEnginesNow()
    try { child.kill('SIGKILL') } catch { /* already dead */ }
  }
})

await check('87/1 stop across sessions: a dead pid is not touched, the record is removed', async () => {
  const enginesDir = mkdtempSync(join(tmpRoot, 'mgr-x2-'))
  const port = await freePort()
  const child = await spawnFakeServe(port, join(tmpRoot, 'run-config-2.json'))
  const deadPid = child.pid
  child.kill('SIGKILL')
  await new Promise((resolve) => child.once('exit', resolve))
  writeFileSync(join(tmpRoot, 'run-config-2.json'), '{}')
  rec.writeServedRecord(enginesDir, { kind: 'serve', pid: deadPid, port, config: join(tmpRoot, 'run-config-2.json'), binary: null, startedAt: '' })
  const { mgr } = makeManager({ enginesDir })
  try {
    assert.equal(await mgr.stop('strata'), false, 'a dead pid must not be acted on')
    assert.equal(rec.readServedRecord(enginesDir), null, 'the stale record is deleted')
  } finally {
    mgr.stopEnginesNow()
  }
})

await check('87/1 stop across sessions: a recycled pid (foreign cmdline) is not touched', async () => {
  const enginesDir = mkdtempSync(join(tmpRoot, 'mgr-x3-'))
  const config = join(tmpRoot, 'run-config-3.json')
  writeFileSync(config, '{}')
  // this very test process: alive, but its cmdline has no 'serve' and no
  // such config path - the recycled-pid case
  rec.writeServedRecord(enginesDir, { kind: 'serve', pid: process.pid, port: 9, config, binary: null, startedAt: '' })
  const { mgr } = makeManager({ enginesDir })
  try {
    assert.equal(await mgr.stop('strata'), false, 'a foreign process must not be killed')
    assert.equal(rec.readServedRecord(enginesDir), null, 'the foreign record is deleted')
  } finally {
    mgr.stopEnginesNow()
  }
})

await check('87/1 stop across sessions: a launch record runs strataStopCommand; a failed stop keeps the record', async () => {
  // launch: the injected stop runner stands in for `strata launch --stop`
  const enginesDir = mkdtempSync(join(tmpRoot, 'mgr-x4-'))
  const ran = []
  const launchMgr = makeManager({ enginesDir, strataHealthIsStrata: async () => true, strataStopRunner: async (cmd) => { ran.push(cmd); return true } })
  try {
    rec.writeServedRecord(enginesDir, { kind: 'launch', pid: 999999, port: 8080, config: null, binary: '/fake/strata', startedAt: '' })
    assert.equal(await launchMgr.mgr.stop('strata'), true)
    assert.equal(ran.length, 1)
    assert.equal(ran[0].binary, '/fake/strata')
    assert.deepEqual(ran[0].args, ['launch', '--stop'])
    assert.equal(rec.readServedRecord(enginesDir), null, 'a successful launch stop removes the record')
  } finally {
    launchMgr.mgr.stopEnginesNow()
  }
  // a serve record whose port never closes: the stop fails, the record stays
  const enginesDir2 = mkdtempSync(join(tmpRoot, 'mgr-x4c-'))
  const killed = []
  const serveMgr = makeManager({
    enginesDir: enginesDir2,
    strataPidAlive: () => true,
    strataCmdline: () => 'strata serve --config /x.json',
    strataHealthIsStrata: async () => true,
    strataKillTree: (pid, signal) => { killed.push(signal); return true },
    strataKillWaitMs: 30,
    portInUse: async () => true,
  })
  try {
    rec.writeServedRecord(enginesDir2, { kind: 'serve', pid: 123456, port: 8080, config: '/x.json', binary: null, startedAt: '' })
    assert.equal(await serveMgr.mgr.stop('strata'), false, 'a port that stays open is a failed stop')
    assert.deepEqual(killed, ['SIGTERM', 'SIGKILL'])
    assert.ok(rec.readServedRecord(enginesDir2), 'the failed stop keeps the record (row 85 F24)')
  } finally {
    serveMgr.mgr.stopEnginesNow()
  }
})

await check('87/1 detect: a valid record marks strata startedByPurr; a stale or foreign one does not; a closed port deletes the record', async () => {
  const config = '/tmp/run-config-detect.json'
  const mk = (over) => makeManager({
    enginesDir: mkdtempSync(join(tmpRoot, 'mgr-d-')),
    strataPidAlive: over.pidAlive ?? (() => true),
    strataCmdline: over.cmdline ?? (() => `strata serve --config ${config}`),
    strataHealthIsStrata: over.health ?? (async () => true),
  })
  try {
    // no record at all: the flag stays off (negative control)
    const plain = mk({})
    let probe = await plain.mgr.probe()
    assert.ok(probe.engines.some((e) => e.id === 'strata'), 'no strata status row')
    assert.notEqual(probe.engines.find((e) => e.id === 'strata').startedByPurr, true, 'a missing record must not mark startedByPurr')
    // a valid record marks it
    const good = mk({})
    rec.writeServedRecord(good.deps.enginesDir, { kind: 'serve', pid: 424242, port: 8080, config, binary: null, startedAt: '' })
    probe = await good.mgr.probe()
    assert.equal(probe.engines.find((e) => e.id === 'strata').startedByPurr, true, 'the valid record was not honoured')
    // a recycled pid (foreign cmdline) does not
    const foreign = mk({ cmdline: () => 'python3 /usr/bin/other --config /elsewhere' })
    rec.writeServedRecord(foreign.deps.enginesDir, { kind: 'serve', pid: 424242, port: 8080, config, binary: null, startedAt: '' })
    probe = await foreign.mgr.probe()
    assert.notEqual(probe.engines.find((e) => e.id === 'strata').startedByPurr, true, 'a foreign record was honoured')
    // a dead pid does not
    const stale = mk({ pidAlive: () => false })
    rec.writeServedRecord(stale.deps.enginesDir, { kind: 'serve', pid: 424242, port: 8080, config, binary: null, startedAt: '' })
    probe = await stale.mgr.probe()
    assert.notEqual(probe.engines.find((e) => e.id === 'strata').startedByPurr, true, 'a stale record was honoured')
    // owner 2026-12-17 addition (the launch-pid answer): when no Strata
    // answers the recorded port any more, detection deletes the record, so a
    // Strata the user starts later on the same port is never taken for purr's
    const closed = mk({ health: async () => false })
    rec.writeServedRecord(closed.deps.enginesDir, { kind: 'serve', pid: 424242, port: 8080, config, binary: null, startedAt: '' })
    probe = await closed.mgr.probe()
    assert.notEqual(probe.engines.find((e) => e.id === 'strata').startedByPurr, true, 'a closed-port record was honoured')
    assert.equal(rec.readServedRecord(closed.deps.enginesDir), null, 'detection did not delete the closed-port serve record')
    // the same for a launch record (its whole proof is the port answering)
    const closedLaunch = mk({ health: async () => false })
    rec.writeServedRecord(closedLaunch.deps.enginesDir, { kind: 'launch', pid: 424242, port: 8080, config: null, binary: null, startedAt: '' })
    probe = await closedLaunch.mgr.probe()
    assert.notEqual(probe.engines.find((e) => e.id === 'strata').startedByPurr, true, 'a closed-port launch record was honoured')
    assert.equal(rec.readServedRecord(closedLaunch.deps.enginesDir), null, 'detection did not delete the closed-port launch record')
    // a foreign cmdline while Strata still answers the port: not honoured,
    // but the record stays (the port is not closed; the stop path deletes it)
    const foreignLive = mk({ cmdline: () => 'python3 /usr/bin/other', health: async () => true })
    rec.writeServedRecord(foreignLive.deps.enginesDir, { kind: 'serve', pid: 424242, port: 8080, config, binary: null, startedAt: '' })
    probe = await foreignLive.mgr.probe()
    assert.notEqual(probe.engines.find((e) => e.id === 'strata').startedByPurr, true, 'a foreign record was honoured')
    assert.ok(rec.readServedRecord(foreignLive.deps.enginesDir), 'detection deleted a record whose port still answers')
  } finally {
    // nothing to stop: no runner entries were made
  }
})

await check('87/1 start paths: the serve path writes the record for real (fake strata inventory)', async () => {
  const enginesDir = mkdtempSync(join(tmpRoot, 'mgr-serve-'))
  const home = mkdtempSync(join(tmpRoot, 'mgr-serve-home-'))
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  const emptyPath = mkdtempSync(join(tmpRoot, 'mgr-serve-path-'))
  const port = await freePort()
  // the model's run config the inventory names, and the fake
  // `strata models list --installed --output json` answer
  const configFile = join(tmpRoot, 'strata-run-config.json')
  writeFileSync(configFile, JSON.stringify({ args: ['serve', '--max-context', '4096'] }))
  const inventoryFile = join(tmpRoot, 'strata-inventory.json')
  writeFileSync(inventoryFile, JSON.stringify({
    schema_version: 1,
    ok: true,
    models: [{ id: 'fx-model', name: 'Fx Model', source_config: configFile, component_status: 'present', missing: [], install_dir: join(tmpRoot, 'strata-install') }],
    install_dirs: [],
  }))
  writeFileSync(join(home, '.local', 'bin', 'strata'), [
    '#!/bin/sh',
    'if [ "$1" = "models" ]; then',
    `  cat '${inventoryFile}'`,
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(join(home, '.local', 'bin', 'strata'), 0o755)
  const { mgr, progress } = makeManager({
    enginesDir,
    homeDir: home,
    pathEnv: emptyPath,
    strataPort: port,
    buildCommand: (engine, ctx) => (engine === 'strata' && !ctx.stop
      ? { binary: process.execPath, args: [FAKE_SERVE, '--port', String(ctx.port)] }
      : { binary: process.execPath, args: ['-e', ''] }),
  })
  try {
    const { taskId } = mgr.start('strata', 'strata:fx-model')
    await waitForPhase(progress, taskId, 'done')
    // the record: kind 'serve', the runner child's pid, the port, the config
    const r = rec.readServedRecord(enginesDir)
    assert.ok(r, 'the serve start did not write served.json')
    assert.equal(r.kind, 'serve')
    assert.equal(r.port, port)
    assert.equal(r.config, configFile, 'the serve record does not name the run config')
    assert.ok(typeof r.binary === 'string' && r.binary !== '', 'the serve record has no binary')
    assert.ok(typeof r.pid === 'number' && r.pid > 0)
    // the in-session stop (the runner path) kills the child, clears the record
    assert.equal(await mgr.stop('strata'), true)
    assert.equal(await portAnswers(`http://127.0.0.1:${port}/health`, 4000), null, 'the serve child survived the stop')
    assert.equal(rec.readServedRecord(enginesDir), null, 'the stop did not clear the record')
  } finally {
    mgr.stopEnginesNow()
    rmSync(home, { recursive: true, force: true })
    rmSync(emptyPath, { recursive: true, force: true })
  }
})

await check('87/1 start paths: the launch path writes the record for real; the serve path write is pinned as a source check', async () => {
  const enginesDir = mkdtempSync(join(tmpRoot, 'mgr-start-'))
  // "strata installed": ~/.local/bin/strata, and an empty PATH so the real
  // machine is never touched
  const home = mkdtempSync(join(tmpRoot, 'mgr-start-home-'))
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  writeFileSync(join(home, '.local', 'bin', 'strata'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(home, '.local', 'bin', 'strata'), 0o755)
  const emptyPath = mkdtempSync(join(tmpRoot, 'mgr-start-path-'))
  const port = await freePort()
  const { mgr, progress } = makeManager({
    enginesDir,
    homeDir: home,
    pathEnv: emptyPath,
    strataPort: port,
    catalog: () => [{
      id: 'f-strata-x', engine: 'strata', label: 'Strata X', sizeBytes: 100, minVramMiB: 0, minRamMiB: 0,
      context: 4096, source: { kind: 'strata', family: 'fx', model: 'SQ-1' }, sourceUrl: 'https://example.invalid/x', checkedAt: '2026-12-16',
    }],
    buildCommand: (engine, ctx) => (engine === 'strata' && !ctx.stop
      ? { binary: process.execPath, args: [FAKE_SERVE, '--port', String(ctx.port)] }
      : { binary: process.execPath, args: ['-e', ''] }),
  })
  try {
    const { taskId } = mgr.start('strata', 'f-strata-x')
    await waitForPhase(progress, taskId, 'done')
    // the record: kind 'launch', the port, no config of purr's
    const r = rec.readServedRecord(enginesDir)
    assert.ok(r, 'the launch start did not write served.json')
    assert.equal(r.kind, 'launch')
    assert.equal(r.port, port)
    assert.equal(r.config, null)
    assert.ok(typeof r.pid === 'number' && r.pid > 0)
    // the in-session stop clears it
    assert.equal(await mgr.stop('strata'), true)
    assert.equal(rec.readServedRecord(enginesDir), null, 'the in-session stop did not clear the record')
    // the serve path's write (source check: reaching it needs a full Strata
    // inventory the fakes cannot cheaply produce; the row's test design for
    // the serve record is the cross-session tests above)
    const managerSrc = src('src/main/domains/setup/internal/manager.ts')
    assert.ok(/writeServedRecord\(this\.deps\.enginesDir, \{\s*kind: 'serve',\s*pid: servePid,/.test(managerSrc), 'the serve path does not write the record after runner.start')
    assert.ok(/const servePid = this\.runner\.get\('strata'\)\?\.child\.pid/.test(managerSrc), 'the serve record does not name the runner child')
    assert.ok(/kind: 'launch',\s*pid: launchPid,/.test(managerSrc), 'the launch path does not write the record')
    assert.ok(/const launchPid = this\.strataLaunchChild\?\.pid/.test(managerSrc), 'the launch record does not name the launch child')
  } finally {
    mgr.stopEnginesNow()
    rmSync(home, { recursive: true, force: true })
    rmSync(emptyPath, { recursive: true, force: true })
  }
})

await check('87/1 renderer: a false stop toasts the row sentence instead of setting stopped (source check)', () => {
  const ctl = src('src/renderer/src/domains/providers/internal/engineControl.ts')
  assert.ok(/export function foreignStopToast/.test(ctl), 'no foreignStopToast helper')
  assert.ok(/Strata was not started by purr; stop it where it was started/.test(ctl), 'the row toast text is missing')
  assert.ok(/export async function stopManaged\(\): Promise<boolean>/.test(ctl), 'stopManaged does not return a boolean')
  assert.ok(/void stopManaged\(\)\.then\(\(stopped\) => \{\s*if \(!stopped\) toast\(foreignStopToast\(ctlEngine\(\)\)\)/.test(ctl), 'the Stop control does not toast a false result')
  const ai = src('src/renderer/src/aiSection.ts')
  assert.ok(/foreignStopToast/.test(ai), 'aiSection does not use foreignStopToast')
  const index = src('src/renderer/src/domains/providers/index.ts')
  assert.ok(/foreignStopToast/.test(index), 'the domain index does not export foreignStopToast')
})

/* ---------------- item 3: the example-prompt link is gone ---------------- */

await check('87/3: the empty chat has no "Try an example prompt" link any more (source checks)', () => {
  const msgs = src('src/renderer/src/domains/chat/internal/messages.ts')
  assert.ok(!/tryExampleLink|EXAMPLE_PROMPT|try-example/.test(msgs), 'the link or its prompt is still in messages.ts')
  const runtime = src('scripts/verify-runtime.mjs')
  // the row57-2 check that pinned the link (and its composer fill) is gone;
  // the row87-3 check pins the absence; the clean-profile check of row 57
  // part 2 (one empty session, no demo sessions) stays
  assert.ok(!/Try an example prompt fills the composer/.test(runtime), 'verify-runtime still pins the link')
  assert.ok(!/data-role="try-example"/.test(runtime), 'verify-runtime still selects the link')
  assert.ok(/row87-3/.test(runtime), 'verify-runtime has no row87-3 absence check')
  assert.ok(/row57-2: a fresh profile shows one empty session/.test(runtime), 'the clean-profile check of row 57 was weakened')
  const decisions = src('scripts/test-owner-decisions.mjs')
  assert.ok(/tryExampleLink|EXAMPLE_PROMPT|try-example/.test(decisions), 'test-owner-decisions does not assert the absence')
})

/* ---------------- item 4: the cut_write retry ---------------- */

await check('87/4: the cut_write retry sends reasoning off + the raised max_tokens, the conversation unchanged', async () => {
  const fake = await fakeModel((res, body, n) => {
    if (n === 1) return reply(res, '{"tool": "write_file", "args": {"path": "a.txt", "content": "line one\\nline two\\nli', 'length')
    return reply(res, '{"answer": "Done - the file is written."}')
  })
  try {
    const evs = await runAgent(fake, {
      extraSettings: { modelConfigs: [{ key: modelKey('fake-ep', 'fake'), contextWindow: 32768, agentTurnTokens: 2048 }] },
    })
    assert.equal(fake.requests.length, 2, 'the cut_write retry did not fire exactly once')
    const r1 = fake.requests[0]
    const r2 = fake.requests[1]
    // the raised max_tokens
    assert.equal(r1.max_tokens, 2048)
    assert.equal(r2.max_tokens, 4096, 'the retry did not raise the turn tokens')
    // thinking off: every provider kind maps reasoning 'off' to its wire
    // fields (wire.ts for the OpenAI-compatible kinds)
    assert.ok(!('reasoning_effort' in r1), 'the first request carried a reasoning level')
    assert.equal(r2.reasoning_effort, 'none')
    assert.deepEqual(r2.chat_template_kwargs, { enable_thinking: false })
    // everything else stays: the conversation plus the smaller-edits system
    // message at the end
    assert.deepEqual(r2.messages.slice(0, -1), r1.messages)
    assert.equal(r2.messages.at(-1).role, 'system')
    assert.equal(r2.messages.at(-1).content, SMALLER_EDITS_SYSTEM_MESSAGE)
    assert.equal(r2.model, r1.model)
    assert.equal(r2.stream, true)
    // the run ends with the retry's answer
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.summary, 'Done - the file is written.')
    assert.ok(!done.endedWithError)
  } finally {
    fake.close()
  }
})

/* ---------------- item 5: the cut-off wording ---------------- */

await check('87/5 pure: cutOffMessage + the thinking sentence + stoppedBeforeCompleteMessage', () => {
  const withThink = turn.cutOffMessage({ evalCount: 1500, thinkingOn: true })
  assert.match(withThink, /^The reply was cut off at 1500 tokens while writing a file\./)
  assert.ok(withThink.endsWith(' Thinking used most of the token limit; a lower reasoning level leaves more room for the file.'), withThink)
  const noThink = turn.cutOffMessage({ evalCount: 1500, thinkingOn: false })
  assert.ok(!/thinking used most/i.test(noThink), noThink)
  const bare = turn.cutOffMessage({})
  assert.ok(!bare.includes('at'), bare)
  assert.equal(
    turn.stoppedBeforeCompleteMessage({ evalCount: 900 }),
    'The model stopped before the file was complete (900 tokens). Retry, or ask for the file in smaller parts.',
  )
  assert.equal(
    turn.stoppedBeforeCompleteMessage({}),
    'The model stopped before the file was complete. Retry, or ask for the file in smaller parts.',
  )
})

await check('87/5 loop: a second attempt ending "length" is the cut-off message (no thinking note: the retry had thinking off)', async () => {
  const fake = await fakeModel((res, body, n) => {
    if (n === 1) return reply(res, '{"tool": "write_file", "args": {"path": "a.txt", "content": "line one\\nli', 'length')
    // the retry also ends 'length' mid-write: the terminal cut-off message
    return reply(res, '{"tool": "write_file", "args": {"path": "a.txt", "content": "still not done\\', 'length')
  })
  try {
    const evs = await runAgent(fake)
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.endedWithError, true)
    assert.ok(done.summary.includes('cut off'), done.summary)
    // review 87 F2: the retry went out with reasoning 'off' and the server
    // reported no reasoning tokens for it, so no thinking note
    assert.ok(!/thinking used most/i.test(done.summary), done.summary)
  } finally {
    fake.close()
  }
})

await check('87/5 review: the thinking note only when the server still reported reasoning tokens for the retry', async () => {
  const fake = await fakeModel((res, body, n) => {
    if (n === 1) return reply(res, '{"tool": "write_file", "args": {"path": "a.txt", "content": "line one\\nli', 'length')
    sseHead(res)
    res.write(tok('{"tool": "write_file", "args": {"path": "a.txt", "content": "still not done\\'))
    res.write(dataLine({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { completion_tokens: 4096, completion_tokens_details: { reasoning_tokens: 3000 } } }))
    res.end('data: [DONE]\n\n')
  })
  try {
    const evs = await runAgent(fake)
    const done = evs.find((e) => e.kind === 'done')
    assert.ok(done.summary.includes('cut off'), done.summary)
    assert.ok(done.summary.endsWith(' Thinking used most of the token limit; a lower reasoning level leaves more room for the file.'), done.summary)
  } finally {
    fake.close()
  }
})

await check('87/5 loop: a second attempt ending "stop" without a complete write gets its own message', async () => {
  const fake = await fakeModel((res, body, n) => {
    if (n === 1) return reply(res, '{"tool": "write_file", "args": {"path": "a.txt", "content": "line one\\nli', 'length')
    // the retry ends 'stop': the model stopped by itself, it was NOT cut off
    return reply(res, '{"tool": "write_file", "args": {"path": "a.txt", "content": "half a file\\', 'stop')
  })
  try {
    const evs = await runAgent(fake)
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.endedWithError, true)
    assert.ok(!done.summary.includes('cut off'), done.summary)
    // the fake reports no usage, so the loop's own token estimate fills N
    assert.match(done.summary, /^The model stopped before the file was complete \(\d+ tokens\)\. Retry, or ask for the file in smaller parts\.$/)
  } finally {
    fake.close()
  }
})

/* ---------------- item 6: HTML preview in the editor ---------------- */

await check('87/6 pure: isHtmlPreviewTab picks the .html/.htm tabs', () => {
  assert.equal(layoutUx.isHtmlPreviewTab('page.html'), true)
  assert.equal(layoutUx.isHtmlPreviewTab('dir/old.HTM'), true)
  assert.equal(layoutUx.isHtmlPreviewTab('notes.txt'), false)
  assert.equal(layoutUx.isHtmlPreviewTab('htmlguide'), false)
  assert.equal(layoutUx.isHtmlPreviewTab('x.htmlx'), false)
})

await check('87/6 main: resolveOpenDefault accepts .html/.htm and still refuses other types', async () => {
  const work = mkdtempSync(join(tmpRoot, 'open-'))
  writeFileSync(join(work, 'page.html'), '<h1>hi</h1>')
  writeFileSync(join(work, 'old.htm'), '<h1>hi</h1>')
  writeFileSync(join(work, 'doc.docx'), 'x')
  writeFileSync(join(work, 'book.xlsx'), 'x')
  writeFileSync(join(work, 'tool.exe'), 'x')
  assert.equal(await explorer.resolveOpenDefault(work, 'page.html'), join(work, 'page.html'))
  assert.equal(await explorer.resolveOpenDefault(work, 'old.htm'), join(work, 'old.htm'))
  assert.equal(await explorer.resolveOpenDefault(work, 'doc.docx'), join(work, 'doc.docx'))
  assert.equal(await explorer.resolveOpenDefault(work, 'book.xlsx'), join(work, 'book.xlsx'))
  await assert.rejects(() => explorer.resolveOpenDefault(work, 'tool.exe'), /Only DOCX, XLSX and HTML files open in the default app\./)
  await assert.rejects(() => explorer.resolveOpenDefault(work, '..'), /Path rejected/)
  rmSync(work, { recursive: true, force: true })
})

await check('87/6 renderer: the HTML tab gets the Preview/Code switch, the sandboxed frame, the note (source checks)', () => {
  const s = src('src/renderer/src/explorerEditor.ts')
  assert.ok(/isHtmlPreviewTab/.test(s), 'the tab switch does not use the pure helper')
  assert.ok(/btnHtmlCode/.test(s) && /btnHtmlPreview/.test(s), 'no Preview/Code switch buttons')
  assert.ok(/frame\.setAttribute\('sandbox', 'allow-scripts'\)/.test(s), 'the iframe is not sandboxed with allow-scripts')
  assert.ok(/Linked files \(CSS, JS, images\) do not load in this preview\./.test(s), 'the linked-files note is missing')
  assert.ok(/'Open in browser'/.test(s), 'the Open in browser button is missing')
  assert.ok(/import \{ serveArtifacts, servedInline \} from '.\/domains\/canvas\/index'/.test(s), 'the serving path is not the canvas domain index')
  const canvas = src('src/renderer/src/domains/canvas/index.ts')
  assert.ok(/servedInline/.test(canvas) && /serveArtifacts/.test(canvas), 'the canvas index does not export the serving pieces')
  // Code is the default view: the preview frame only in the preview mode
  assert.ok(/tab\.htmlPreview === true/.test(s), 'no preview/code mode state')
})

await check('87/6 review: an html preview gets a new served id when its text changes (no cached page)', () => {
  let n = 0
  const mint = () => `id${++n}`
  const a = layoutUx.htmlPreviewServeId(undefined, '<p>one</p>', mint)
  assert.deepEqual(a, { id: 'id1', content: '<p>one</p>', dropId: null })
  const same = layoutUx.htmlPreviewServeId(a, '<p>one</p>', mint)
  assert.equal(same.id, 'id1')
  assert.equal(same.dropId, null)
  const edited = layoutUx.htmlPreviewServeId(a, '<p>two</p>', mint)
  assert.equal(edited.id, 'id2')
  assert.equal(edited.dropId, 'id1')
  const ed = src('src/renderer/src/explorerEditor.ts')
  const body = ed.slice(ed.indexOf('function htmlPreviewBody'), ed.indexOf('async function openTabInDefaultApp'))
  assert.match(body, /htmlPreviewServeId\(htmlPreviewIds\.get\(tab\.rel\), content, newArtifactId\)/)
  assert.match(body, /servedInline\.delete\(`\$\{next\.dropId\}\/1`\)/)
})

/* ---------------- item 7: Delete in the Explorer ---------------- */

await check('87/7 pure: trashExplorerPath refuses what it must, trashes a file and a folder', async () => {
  const work = mkdtempSync(join(tmpRoot, 'trash-'))
  mkdirSync(join(work, 'sub'), { recursive: true })
  writeFileSync(join(work, 'f.txt'), 'x')
  writeFileSync(join(work, '.hidden'), 'x')
  const trashed = []
  const deps = { trash: async (abs) => { trashed.push(abs) } }
  // the work folder itself
  assert.equal((await explorer.trashExplorerPath(work, '', deps)).error, 'The work folder itself cannot be deleted.')
  assert.equal((await explorer.trashExplorerPath(work, '.', deps)).error, 'The work folder itself cannot be deleted.')
  // an absolute path
  assert.equal((await explorer.trashExplorerPath(work, '/etc/passwd', deps)).error, 'Choose a file or folder inside the work folder.')
  // '..' and a symlink escape
  const up = await explorer.trashExplorerPath(work, '..', deps)
  assert.equal(up.ok, false)
  assert.match(up.error ?? '', /Path rejected/)
  const outside = mkdtempSync(join(tmpRoot, 'outside-'))
  symlinkSync(outside, join(work, 'link'))
  const link = await explorer.trashExplorerPath(work, 'link', deps)
  assert.equal(link.ok, false)
  assert.match(link.error ?? '', /Path rejected/)
  // the protected folders (the injected provider stands in for the memory
  // domain's list the IPC wiring registers)
  explorer.setExplorerProtectedProvider(() => [join(work, 'sub')])
  try {
    const prot = await explorer.trashExplorerPath(work, 'sub', deps)
    assert.equal(prot.ok, false)
    assert.match(prot.error ?? '', /Path rejected \(protected folder\)/)
  } finally {
    explorer.setExplorerProtectedProvider(() => [])
  }
  // nothing was trashed by any refusal
  assert.deepEqual(trashed, [])
  // a file and a folder
  const fileRes = await explorer.trashExplorerPath(work, 'f.txt', deps)
  assert.deepEqual(fileRes, { ok: true, error: null, path: join(work, 'f.txt') })
  const dirRes = await explorer.trashExplorerPath(work, 'sub', deps)
  assert.deepEqual(dirRes, { ok: true, error: null, path: join(work, 'sub') })
  assert.deepEqual(trashed, [join(work, 'f.txt'), join(work, 'sub')])
  // a trash that throws surfaces its message
  const boom = await explorer.trashExplorerPath(work, '.hidden', { trash: async () => { throw new Error('boom') } })
  assert.equal(boom.ok, false)
  assert.equal(boom.error, 'boom')
  assert.equal(boom.path, join(work, '.hidden'))
  // hidden test mode trashes nothing and answers the path (the reveal pattern)
  const hiddenRes = await explorer.trashExplorerPath(work, 'f2.txt', { hidden: true, trash: async () => { throw new Error('must not run') } })
  assert.deepEqual(hiddenRes, { ok: true, error: null, path: join(work, 'f2.txt') })
  rmSync(work, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

await check('87/7 pure: relsAtOrUnder closes the tabs at or under the deleted path', () => {
  const rels = ['a/b.txt', 'a/c/d.txt', 'e.txt', 'ab.txt', 'a']
  assert.deepEqual(layoutUx.relsAtOrUnder(rels, 'a'), ['a/b.txt', 'a/c/d.txt', 'a'])
  assert.deepEqual(layoutUx.relsAtOrUnder(rels, 'a/c'), ['a/c/d.txt'])
  assert.deepEqual(layoutUx.relsAtOrUnder(rels, 'gone'), [])
  assert.deepEqual(layoutUx.relsAtOrUnder(rels, ''), [], 'an empty rel matches nothing')
})

await check('87/7 wiring: the IPC, the preload, the contract, the context menu (source checks)', () => {
  const ipc = src('src/main/domains/documents/internal/explorerIpc.ts')
  assert.ok(/ipcMain\.handle\('explorer:trash'/.test(ipc), 'no explorer:trash handler')
  assert.ok(/Open a session to delete files\./.test(ipc), 'the project-view refusal is missing')
  assert.ok(/workFolderForSession\(r\.sessionId\)/.test(ipc), 'the work folder does not come from the session')
  assert.ok(/shell\.trashItem\(abs\)/.test(ipc), 'the handler does not use shell.trashItem')
  assert.ok(!/r\.workFolder|req\.workFolder/.test(ipc), 'the handler trusts a renderer-sent work folder')
  const preload = src('src/preload/index.ts')
  assert.ok(/trash: \(req: \{ sessionId: string; rel: string \}\)/.test(preload), 'the preload has no explorer.trash')
  const contract = src('src/shared/contracts/types.ts')
  assert.ok(/trash\(req: \{ sessionId: string; rel: string \}\): Promise<\{ ok: boolean; error: string \| null; path: string \| null \}>/.test(contract), 'the contract has no trash')
  const html = src('src/renderer/index.html')
  assert.ok(/id="btnCtxDelete"/.test(html), 'no Delete item in the context menu')
  assert.ok(/id="explorerDeleteConfirm"/.test(html) && /id="btnCtxDeleteCancel"/.test(html) && /id="btnCtxDeleteConfirm"/.test(html), 'the inline confirm is missing')
  assert.ok(/>Move to Trash</.test(html), 'the confirm button text is missing')
  const ed = src('src/renderer/src/explorerEditor.ts')
  assert.ok(/Move \$\{basename\(rel\)\} to the Trash\?/.test(ed), 'the confirm does not name the item')
  assert.ok(/relsAtOrUnder\(tabs\.map\(\(t\) => t\.rel\), rel\)/.test(ed), 'the deleted path does not close the tabs under it')
  assert.ok(/api\.explorer\.trash\(/.test(ed), 'the renderer does not call explorer.trash')
})

/* ---------------- item 8: the editor tab bar overflow ---------------- */

await check('87/8 pure + source: the wheel scrolls the tab bar, the active tab stays in view', () => {
  assert.equal(layoutUx.tabWheelScrollLeft(120), 120)
  assert.equal(layoutUx.tabWheelScrollLeft(-120), -120)
  assert.equal(layoutUx.tabWheelScrollLeft(3, 1), 120, 'lines normalise to pixels')
  assert.equal(layoutUx.tabWheelScrollLeft(1, 2), 320, 'pages normalise to pixels')
  assert.equal(layoutUx.tabWheelScrollLeft(0), 0)
  assert.equal(layoutUx.tabWheelScrollLeft(Number.NaN), 0)
  const s = src('src/renderer/src/explorerEditor.ts')
  assert.ok(/\$\('#editorTabList'\)/.test(s), 'no wheel listener on the tab list')
  assert.ok(/tabList\?\.addEventListener\('wheel'/.test(s), 'the tab list has no wheel listener')
  assert.ok(/passive: false/.test(s), 'the wheel listener is passive (it cannot scroll)')
  assert.ok(/tabList\.scrollLeft \+= tabWheelScrollLeft\(ev\.deltaY, ev\.deltaMode\)/.test(s), 'the wheel does not scroll horizontally')
  assert.ok(/scrollIntoView\(\{ inline: 'nearest', block: 'nearest' \}\)/.test(s), 'the active tab is not brought into view')
})

/* ---------------- item 9: the agent loop ---------------- */

const work87 = mkdtempSync(join(tmpRoot, 'work-'))
for (let i = 1; i <= 10; i++) writeFileSync(join(work87, `r${i}.txt`), 'line one\nline two\n')
writeFileSync(join(work87, 'a.txt'), 'one\ntwo\nthree\n')

await check('87/9a: ten read-only calls nudge, nine do not; the row sentence lands on the tenth read', async () => {
  const steps = []
  for (let i = 1; i <= 10; i++) steps.push(`{"tool": "read_file", "args": {"path": "r${i}.txt"}}`)
  steps.push('{"answer": "I have read all ten files."}')
  const fake = await fakeModel((res, body, n) => reply(res, steps[Math.min(n - 1, steps.length - 1)]))
  try {
    const evs = await runAgent(fake, { sessionOverrides: { workFolder: work87 } })
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.summary, 'I have read all ten files.')
    assert.ok(!done.endedWithError)
    assert.equal(fake.requests.length, 11)
    // the nudge lands on the observation of the 10th read (requests[k]
    // carries the observation of call k), and on nothing before
    for (let k = 1; k <= 9; k++) {
      assert.ok(!obsAfter(fake.requests, k).includes('without changing anything'), `request ${k + 1} was nudged at ${k} reads`)
    }
    assert.ok(
      obsAfter(fake.requests, 10).includes('You have read 10 files without changing anything. If you know enough, make the change now.'),
      obsAfter(fake.requests, 10),
    )
  } finally {
    fake.close()
  }
})

await check('87/9a (owner 2026-12-17): the nudge survives a big file - it goes after the observation cut', async () => {
  // the 99-read run: every read was a big file, the nudge was appended before
  // the 6000-char cut and the model never saw it
  const big = mkdtempSync(join(tmpRoot, 'work-big-'))
  for (let i = 1; i <= 10; i++) writeFileSync(join(big, `b${i}.txt`), `${'x'.repeat(120)}\n`.repeat(90))
  const steps = []
  for (let i = 1; i <= 10; i++) steps.push(`{"tool": "read_file", "args": {"path": "b${i}.txt"}}`)
  steps.push('{"answer": "Read them."}')
  const fake = await fakeModel((res, body, n) => reply(res, steps[Math.min(n - 1, steps.length - 1)]))
  try {
    // a model with a large window: no compaction (a compaction's summary
    // request would take one of the fake's scripted replies)
    await runAgent(fake, { sessionOverrides: { workFolder: big }, extraSettings: { modelConfigs: [{ key: 'fake-ep::fake', contextWindow: 262144 }] } })
    const tenth = obsAfter(fake.requests, 10)
    assert.ok(tenth.length > 6000, `the observation was not big (${tenth.length} chars): the case is not exercised`)
    assert.ok(tenth.includes('You have read 10 files without changing anything. If you know enough, make the change now.'), `${fake.requests.length} requests; head: ${JSON.stringify(tenth.slice(0, 200))}`)
  } finally {
    fake.close()
  }
})

await check('owner 2026-12-17: a step announced with a tool result the model wrote itself is caught, and the nudge names it', async () => {
  const t = await import('../src/main/domains/agent-runtime/internal/turn.ts')
  const tools = 'list_files, read_file, search_code, read_document, search_in_documents, extract_table, move_file, rename_file, write_report, edit_file, write_file, run_shell, start_process, process_output, stop_process, system_info, remember_fact, forget_fact, fetch_url, update_plan, web_search, wikipedia_lookup, github_search, stackoverflow_search, use_skill, read_skill_file, export_document'
  const a = `I'll start by exploring the project structure to find the Strata settings component and related files.\n⚠️ update_plan: Unknown tool. Available: ${tools}`
  const b = `Let me look at the engine settings page (the 'config' page) and the Strata-specific tuning fields.\n⚠️ search_code: Unknown tool. Available: ${tools}`
  for (const text of [a, b]) {
    assert.equal(t.isAnnouncement(text), true, text.slice(0, 60))
    assert.equal(t.withoutFakeToolResults(text).found, true)
  }
  assert.equal(t.withoutFakeToolResults('OBSERVATION from read_file:\nContent of a.ts').found, true)
  // a real answer is left alone
  assert.equal(t.withoutFakeToolResults('The model-level fields are context, MTP and KV.').found, false)
  assert.equal(t.isAnnouncement('The model-level fields are context, MTP and KV.'), false)
  assert.match(t.FAKE_RESULT_NUDGE, /wrote a tool result yourself/)
})

await check('87/9b: the same path+range reads as "Already shown"; a different range or a changed file reads normally', async () => {
  const steps = [
    '{"tool": "read_file", "args": {"path": "a.txt"}}',                       // 1: full read, remembered
    '{"tool": "read_file", "args": {"path": "a.txt"}}',                       // 2: already shown
    '{"tool": "read_file", "args": {"path": "a.txt", "startLine": 2}}',       // 3: a different range
    '{"tool": "read_file", "args": {"path": "a.txt", "startLine": 2}}',       // 4: already shown (range)
    '{"tool": "write_file", "args": {"path": "a.txt", "content": "changed\\n"}}', // 5: mutating
    '{"tool": "read_file", "args": {"path": "a.txt"}}',                       // 6: changed since -> normal
    '{"answer": "Done."}',
  ]
  const fake = await fakeModel((res, body, n) => reply(res, steps[Math.min(n - 1, steps.length - 1)]))
  try {
    const evs = await runAgent(fake, { sessionOverrides: { workFolder: work87 } })
    const done = evs.find((e) => e.kind === 'done')
    assert.ok(done.summary.startsWith('Done.'))
    assert.equal(fake.requests.length, 7)
    // call 1: the content, no pointer
    assert.ok(obsAfter(fake.requests, 1).includes('one'), obsAfter(fake.requests, 1))
    assert.ok(!obsAfter(fake.requests, 1).includes('Already shown'))
    // call 2: the pointer names the step and the path
    assert.ok(
      obsAfter(fake.requests, 2).includes('Already shown above (step 1): a.txt. Use it, or read a different part.'),
      obsAfter(fake.requests, 2),
    )
    // call 3: a different range reads normally
    assert.ok(!obsAfter(fake.requests, 3).includes('Already shown'), obsAfter(fake.requests, 3))
    assert.ok(obsAfter(fake.requests, 3).includes('two'), obsAfter(fake.requests, 3))
    // call 4: the same range again is already shown (step 3)
    assert.ok(obsAfter(fake.requests, 4).includes('Already shown above (step 3): a.txt'), obsAfter(fake.requests, 4))
    // call 6: the write cleared the entry, the read is the new content
    assert.ok(!obsAfter(fake.requests, 6).includes('Already shown'), obsAfter(fake.requests, 6))
    assert.ok(obsAfter(fake.requests, 6).includes('changed'), obsAfter(fake.requests, 6))
  } finally {
    fake.close()
  }
})

await check('87/9b review: a changed file is never "already shown", whatever path spelling or tool changed it', async () => {
  writeFileSync(join(work87, 'b.txt'), 'first\n')
  const steps = [
    '{"tool": "read_file", "args": {"path": "./b.txt"}}',                             // 1: remembered
    '{"tool": "write_file", "args": {"path": "b.txt", "content": "second version\\n"}}', // 2: same file, other spelling
    '{"tool": "read_file", "args": {"path": "./b.txt"}}',                             // 3: must read the new content
    '{"tool": "read_file", "args": {"path": "./b.txt"}}',                             // 4: changed outside the loop before this call
    '{"answer": "Done."}',
  ]
  const fake = await fakeModel((res, body, n) => {
    // between call 3 and call 4 the file changes outside any mutating tool
    // (the user's editor, an MCP server): size and mtime differ
    if (n === 4) writeFileSync(join(work87, 'b.txt'), 'third, edited outside the run\n')
    reply(res, steps[Math.min(n - 1, steps.length - 1)])
  })
  try {
    const evs = await runAgent(fake, { sessionOverrides: { workFolder: work87 } })
    assert.equal(evs.find((e) => e.kind === 'done').summary, 'Done.')
    assert.ok(!obsAfter(fake.requests, 3).includes('Already shown'), obsAfter(fake.requests, 3))
    assert.ok(obsAfter(fake.requests, 3).includes('second version'), obsAfter(fake.requests, 3))
    assert.ok(!obsAfter(fake.requests, 4).includes('Already shown'), obsAfter(fake.requests, 4))
    assert.ok(obsAfter(fake.requests, 4).includes('third, edited outside the run'), obsAfter(fake.requests, 4))
  } finally {
    fake.close()
  }
})

await check('87/9c: the identical-call guard ends the run at the FOURTH identical call', async () => {
  // pure: three identical calls do not trip, the fourth does
  const g = new IdenticalCallGuard()
  assert.equal(g.observe('list_files', {}).tripped, false)
  assert.equal(g.observe('list_files', {}).tripped, false)
  assert.equal(g.observe('list_files', {}).tripped, false)
  const fourth = g.observe('list_files', {})
  assert.equal(fourth.tripped, true)
  assert.equal(fourth.count, 4)
  // the loop: identical read_file calls end the run naming the call
  const fake = await fakeModel((res) => reply(res, '{"tool": "read_file", "args": {"path": "a.txt"}}'))
  try {
    const evs = await runAgent(fake, { sessionOverrides: { workFolder: work87 } })
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.endedWithError, true)
    assert.equal(done.summary, 'Repetition guard: the model called read_file with identical arguments 4 times in a row. The run was stopped.')
    assert.equal(fake.requests.length, 4)
  } finally {
    fake.close()
  }
})

await check('87/9d: at the step limit one more tool-less turn answers; its text is the partial answer', async () => {
  const fake = await fakeModel((res, body, n) => {
    const last = body.messages.at(-1)
    if (last && typeof last.content === 'string' && last.content.includes('Step limit reached. Answer now')) {
      return reply(res, '{"answer": "I read two files. I did not get to the change."}')
    }
    return reply(res, `{"tool": "read_file", "args": {"path": "r${n}.txt"}}`)
  })
  try {
    process.env.PURR_TEST_RUN_CEILING = '2'
    const evs = await runAgent(fake, {
      sessionOverrides: { workFolder: work87 },
    }).finally(() => { delete process.env.PURR_TEST_RUN_CEILING })
    assert.equal(fake.requests.length, 3, 'the final turn was not asked exactly once')
    // the message is the row's, verbatim, as a user message
    assert.equal(fake.requests[2].messages.at(-1).content, 'Step limit reached. Answer now with what you found and what you changed; say what you did not get to.')
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.summary, 'I read two files. I did not get to the change.')
    assert.equal(done.partial, true, 'the done event is not marked partial')
    assert.ok(!done.endedWithError)
    assert.ok(evs.some((e) => e.kind === 'token'), 'the partial answer was not streamed')
    // the renderer side: the view carries partial, the card notes it
    assert.ok(agentView, 'agentView.ts did not import')
    const rid = 'r87-partial'
    agentView.applyAgentEvent(rid, { kind: 'done', runId: rid, stats: { tokPerSec: 0, evalCount: 0 }, summary: done.summary, partial: true })
    assert.equal(agentView.getView(rid).partial, true)
    const plain = 'r87-plain'
    agentView.applyAgentEvent(plain, { kind: 'done', runId: plain, stats: { tokPerSec: 0, evalCount: 0 }, summary: 'All done.' })
    assert.ok(agentView.getView(plain).partial !== true)
    const runCard = src('src/renderer/src/domains/chat/internal/runCard.ts')
    assert.ok(/Partial answer: the run stopped before it finished\./.test(runCard), 'the card has no partial note')
    const agentRuns = src('src/renderer/src/domains/chat/internal/agentRuns.ts')
    assert.ok(/m\.partial = view\.partial === true/.test(agentRuns), 'the run message does not carry partial')
    const contract = src('src/shared/contracts/agent.ts')
    assert.ok(/partial\?: boolean/.test(contract), 'the done contract has no partial')
  } finally {
    fake.close()
  }
})

await check('87/9d: the old error shows only when the final turn gives no text', async () => {
  const fake = await fakeModel((res, body, n) => {
    // every turn (including the tool-less final one) sends a tool call: the
    // repair retry cannot fix it, the final turn has no text
    if (n <= 2) return reply(res, `{"tool": "read_file", "args": {"path": "r${n}.txt"}}`)
    return reply(res, '{"tool": "read_file", "args": {"path": "r10.txt"}}')
  })
  try {
    process.env.PURR_TEST_RUN_CEILING = '2'
    const evs = await runAgent(fake, {
      sessionOverrides: { workFolder: work87 },
    }).finally(() => { delete process.env.PURR_TEST_RUN_CEILING })
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.summary, 'Stopped after 2 steps (the safety ceiling) without a final answer.')
    assert.equal(done.endedWithError, true)
    assert.ok(done.partial === undefined || done.partial === false, 'an errored run is not a partial answer')
  } finally {
    fake.close()
  }
})

/* ---------------- owner 2026-12-17: no step limit, the target guard ---------------- */

await check('owner 2026-12-17: no run reads a step budget; the Max agent steps field and the preset step counts are gone', () => {
  const l = src('src/main/domains/agent-runtime/internal/loop.ts')
  assert.ok(!/stepBudget\(/.test(l), 'the loop still computes a step budget')
  assert.ok(/const maxSteps = runCeiling\(\)/.test(l), 'the loop does not use the safety ceiling')
  assert.equal(loop.RUN_SAFETY_CEILING, 1000)
  const html = src('src/renderer/index.html')
  assert.ok(!/id="setMaxStepsCode"/.test(html), 'the Max agent steps field is still there')
  const sv = src('src/renderer/src/settingsView.ts')
  // owner 2026-12-17: the three preset cards are gone entirely
  assert.ok(!/AGENT_PRESETS|presetAgent/.test(sv), 'the agent presets are still wired in the view')
  assert.ok(!/presetAgent|agentPresetState/.test(html), 'the preset cards are still in the markup')
})

await check('owner 2026-12-17 pure: TargetGuard notes at 3/6/9, refuses at 15 of the last 30, forgets on a change', async () => {
  const { TargetGuard, targetOf } = await import('../src/main/domains/agent-runtime/internal/targetGuard.ts')
  const g = new TargetGuard()
  const q = { query: 'MTP', path: 'src' }
  const notes = []
  for (let i = 1; i <= 14; i++) {
    const v = g.check('search_code', q)
    assert.equal(v.refused, null, `call ${i} refused`)
    if (v.note) notes.push(i)
  }
  assert.deepEqual(notes, [3, 6, 9])
  const fifteenth = g.check('search_code', { query: ' mtp ', path: 'src' })
  assert.ok(fifteenth.refused && /15 times in your last 30 calls/.test(fifteenth.refused), 'case and spaces make another target')
  assert.ok(g.check('search_code', q).refused, 'a refused target ran again before a change')
  assert.equal(g.check('search_code', { query: 'MTP layer' }).refused, null, 'another query was refused')
  g.changed()
  assert.equal(g.check('search_code', q).refused, null, 'a change did not lift the refusal')
  // the window: one ask in three never reaches 15 of the last 30
  const w = new TargetGuard()
  for (let i = 0; i < 60; i++) {
    const v = i % 3 === 0 ? w.check('read_file', { path: 'a.ts' }) : w.check('list_files', { dir: `d${i}` })
    assert.equal(v.refused, null, `call ${i} refused inside a spread window`)
  }
  // paging: another range of the same file is another target
  assert.notEqual(targetOf('read_file', { path: 'a.ts', startLine: 1, endLine: 200 }).key, targetOf('read_file', { path: 'a.ts', startLine: 201, endLine: 400 }).key)
  // calls that change something, and the plan, have no target
  for (const n of ['write_file', 'edit_file', 'run_shell', 'update_plan']) assert.equal(targetOf(n, { path: 'a.ts' }), null, n)
})

await check('audit P0-4: TargetGuard normalizes path targets and covers document lookups', async () => {
  const { TargetGuard, targetOf } = await import('../src/main/domains/agent-runtime/internal/targetGuard.ts')
  assert.equal(targetOf('read_file', { path: './src//a.ts' }).key, targetOf('read_file', { path: 'src/a.ts' }).key)
  assert.equal(targetOf('read_file', { path: 'src\\A.TS' }).key, targetOf('read_file', { path: 'src/a.ts' }).key)
  assert.equal(targetOf('read_file', { path: 'sub/../a.pdf' }).key, targetOf('read_file', { path: 'a.pdf' }).key)
  assert.equal(targetOf('read_file', { path: 'src/./a.ts' }).key, targetOf('read_file', { path: 'src/a.ts' }).key)
  assert.equal(targetOf('search_code', { query: 'x', path: './src' }).key, targetOf('search_code', { query: 'x', path: 'src' }).key)
  assert.equal(targetOf('search_in_documents', { query: 'x', path: './docs/' }).key, targetOf('search_in_documents', { query: 'x', path: 'docs' }).key)
  assert.equal(targetOf('list_files', { dir: './src/' }).key, targetOf('list_files', { dir: 'src' }).key)
  assert.ok(targetOf('read_document', { path: 'a.pdf' }), 'read_document has no target')
  assert.ok(targetOf('search_in_documents', { query: 'x' }), 'search_in_documents has no target')
  assert.ok(targetOf('extract_table', { path: 'a.csv' }), 'extract_table has no target')
  assert.notEqual(targetOf('read_document', { path: 'a.pdf' }).key, targetOf('extract_table', { path: 'a.pdf' }).key)
  const g = new TargetGuard()
  for (let i = 0; i < 14; i++) assert.equal(g.check('read_document', { path: './a.pdf' }).refused, null, `call ${i + 1} refused early`)
  assert.ok(g.check('read_document', { path: 'a.pdf' }).refused, 'the 15th ask with a different spelling was not refused')
})

await check('owner 2026-12-17: in a run the same search gets the note first at the 3rd ask, is refused at the 15th, and the run goes on to an answer', async () => {
  // the same search every other call (four identical calls in a row would
  // trip the repetition guard first): its 3rd ask is call 5, its 15th call 29
  const steps = []
  for (let i = 1; i <= 15; i++) {
    steps.push('{"tool": "search_code", "args": {"query": "line"}}')
    if (i < 15) steps.push(`{"tool": "search_code", "args": {"query": "other${i}"}}`)
  }
  steps.push('{"answer": "Found it."}')
  const fake = await fakeModel((res, body, n) => reply(res, steps[Math.min(n - 1, steps.length - 1)]))
  try {
    const evs = await runAgent(fake, { sessionOverrides: { workFolder: work87 }, extraSettings: { modelConfigs: [{ key: 'fake-ep::fake', contextWindow: 262144 }] } })
    const done = evs.find((e) => e.kind === 'done')
    assert.equal(done.summary, 'Found it.')
    assert.ok(!done.endedWithError)
    const third = obsAfter(fake.requests, 5)
    assert.ok(/^OBSERVATION from search_code:\nNote: this is the 3rd time you ask for the search "line"/.test(third), JSON.stringify(third.slice(0, 160)))
    assert.ok(!obsAfter(fake.requests, 3).includes('Note: this is'), 'the 2nd ask was noted')
    const fifteenth = obsAfter(fake.requests, 29)
    assert.ok(/Refused: you asked for the search "line" 15 times/.test(fifteenth), JSON.stringify(fifteenth.slice(0, 200)))
    assert.ok(!/r1\.txt/.test(fifteenth), 'the refused search ran anyway')
  } finally {
    fake.close()
  }
})

/* ---------------- row 87 item 2: the project-delete session re-pointing ---------------- */

await check('87/2a: repointMovedSessions moves the project sessions to General and counts them', () => {
  const ss = [
    { id: 's1', projectId: 'p1', workFolder: null },
    { id: 's2', projectId: 'p2', workFolder: '/x' },
  ]
  const moved = ux.repointMovedSessions(ss, 'p1', null)
  assert.equal(moved, 1)
  assert.equal(ss[0].projectId, null)
  assert.equal(ss[1].projectId, 'p2')
})

await check('87/2a: repointMovedSessions nulls the workFolder only when it equals the removed project rootFolder', () => {
  const ss = [
    { id: 's1', projectId: 'p1', workFolder: '/tmp/proj' },
    { id: 's2', projectId: 'p1', workFolder: '/tmp/chosen' },
    { id: 's3', projectId: 'p1', workFolder: undefined },
  ]
  ux.repointMovedSessions(ss, 'p1', '/tmp/proj')
  assert.equal(ss[0].workFolder, null)
  assert.equal(ss[1].workFolder, '/tmp/chosen')
  assert.equal(ss[2].workFolder, undefined)
  assert.ok(ss.every((s) => s.projectId === null))
})

await check('87/2a: removeProject reads the rootFolder before filtering and calls the helper on the session list', () => {
  const projSrc = src('src/renderer/src/domains/workspace/internal/projects.ts')
  assert.ok(/const rootFolder = typeof removed\?\.rootFolder === 'string'/.test(projSrc), 'removeProject does not read the rootFolder before filtering')
  assert.ok(/repointMovedSessions\(state\.sessions, id, rootFolder\)/.test(projSrc), 'removeProject does not re-point the moved sessions')
  assert.ok(/That folder is already a project/.test(projSrc), 'the duplicate-folder toast text is missing')
})

await check('87/2b: reusableEmptySession never reuses an empty session WITH a workFolder in General', () => {
  const ss = [
    { id: 's1', messages: [], files: [], projectId: null, workFolder: '/tmp/w' },
    { id: 's2', messages: [], files: [], projectId: null, workFolder: null },
    { id: 's3', messages: [], files: [], projectId: 'p1', workFolder: '/tmp/w' },
  ]
  // General: the folder-bound empty one is never reused, the clean one is
  assert.equal(ux.reusableEmptySession(ss, null, null)?.id, 's2')
  // in a project the work folder does not matter
  assert.equal(ux.reusableEmptySession(ss, 'p1', null)?.id, 's3')
  // only folder-bound empties in General: nothing to reuse
  assert.equal(ux.reusableEmptySession([{ id: 's9', messages: [], files: [], projectId: null, workFolder: '/tmp/w' }], null, null), null)
})

/* ---------------- cleanup ---------------- */

for (const c of spawned) {
  try { c.kill('SIGKILL') } catch { /* already gone */ }
}
rmSync(tmpRoot, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)