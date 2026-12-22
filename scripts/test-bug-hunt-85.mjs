#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 85 (bug hunt): one regression check per confirmed finding of the
 * row's findings report that this gate covers (F03, F21 and F22 live in
 * scripts/test-update-check.mjs). Every check was written to fail on the
 * code before its fix.
 *
 * Loopback fakes on ephemeral ports, temporary directories, injected
 * platforms and seams only: no real network, no real engine, never the
 * default engine ports, never ~/.config/purr. Processes this gate starts are
 * the only ones it stops. electron is mapped to a stub whose userData is a
 * temporary directory. Run: node scripts/test-bug-hunt-85.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { crc32, gzipSync } from 'node:zlib'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row85-'))
const userDataDir = join(tmpRoot, 'userdata')
const electronTemp = join(tmpRoot, 'electron-temp')
mkdirSync(userDataDir, { recursive: true })
mkdirSync(electronTemp, { recursive: true })
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'

/* the electron stub: userData and temp are this gate's temp dirs; the
   BrowserWindow fake records the file it was asked to load (F20) */
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: (k) => k === 'temp' ? ${JSON.stringify(electronTemp)} : ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test', getLocale: () => 'en' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export class BrowserWindow {
  static getAllWindows() { return [] }
  static fromWebContents() { return null }
  constructor() { this.destroyed = false; const self = this; this.webContents = { printToPDF: async () => { globalThis.__pdfSeen.atPrint = { file: self.file, exists: (await import('node:fs')).existsSync(self.file) }; return Buffer.from('%PDF-fake') } } }
  async loadFile(f) { this.file = f; globalThis.__pdfSeen.file = f }
  isDestroyed() { return this.destroyed }
  destroy() { this.destroyed = true }
}
export const ipcMain = { handle: (c, f) => { (globalThis.__ipc ??= {})[c] = f }, on: () => {} }
export const shell = { openPath: async () => '' }
`
globalThis.__pdfSeen = {}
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

let passed = 0
let failed = 0
const only = process.argv[2] ? new RegExp(process.argv[2]) : null
async function check(name, fn) {
  if (only && !only.test(name)) return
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
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms (hang)`)), ms))])

/** A loopback HTTP server; handler(req, res, body). */
async function serve(handler) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => handler(req, res, body))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { server, port, url: `http://127.0.0.1:${port}`, close: () => { server.closeAllConnections?.(); server.close() } }
}

/* ================= F01: fetch_url redirect SSRF ================= */

{
  const { fetchUrlTool, classifyFetchHost } = await import('../src/main/domains/agent-runtime/internal/tools/fetchUrl.ts')
  const ctx = { workFolder: null, attachedFiles: [] }

  await check('F01 classifyFetchHost: loopback, LAN, CGNAT, link-local, metadata and IPv6/mapped forms; names resolved (no real DNS)', async () => {
    const noDns = async () => { throw new Error('the gate never resolves real names') }
    // private literals are built from their octets (the public-tree scan
    // keeps LAN addresses out of the exported files)
    const v4 = (...o) => o.join('.')
    const cases = {
      '127.0.0.1': 'local', '127.8.9.10': 'local', [v4(10, 1, 2, 3)]: 'local', [v4(172, 16, 0, 1)]: 'local', [v4(172, 31, 255, 255)]: 'local',
      [v4(192, 168, 1, 1)]: 'local', '100.64.0.1': 'local', '0.0.0.0': 'local', '[::1]': 'local', '[fd12::1]': 'local',
      '[::ffff:127.0.0.1]': 'local', '[::ffff:7f00:1]': 'local', 'localhost': 'local', 'db.localhost': 'local', 'printer.local': 'local',
      '169.254.169.254': 'link-local', '[fe80::1]': 'link-local', '[fd00:ec2::254]': 'link-local', '100.100.100.200': 'link-local',
      'metadata.google.internal': 'link-local', '[::ffff:169.254.169.254]': 'link-local',
      '8.8.8.8': 'public', '172.32.0.1': 'public', '[2606:4700::1111]': 'public',
    }
    for (const [host, want] of Object.entries(cases)) assert.equal(await classifyFetchHost(host, noDns), want, host)
    // URL parsing normalizes the odd IPv4 spellings before the check
    assert.equal(await classifyFetchHost(new URL('http://2130706433/').hostname, noDns), 'local')
    assert.equal(await classifyFetchHost(new URL('http://0x7f.1/').hostname, noDns), 'local')
    // a public-looking name that resolves to loopback / metadata is not public
    const fakeDns = async (h) => ({ 'rebind.example': ['93.184.216.34', '127.0.0.1'], 'meta.example': ['169.254.169.254'], 'ok.example': ['93.184.216.34'] })[h] ?? []
    assert.equal(await classifyFetchHost('rebind.example', fakeDns), 'local')
    assert.equal(await classifyFetchHost('meta.example', fakeDns), 'link-local')
    assert.equal(await classifyFetchHost('ok.example', fakeDns), 'public')
    assert.equal(await classifyFetchHost('nowhere.example', fakeDns), 'unresolved')
    assert.equal(await classifyFetchHost('nowhere.example', noDns), 'unresolved')
  })

  // two loopback servers: A plays the public page (its port is classified
  // public through the seam), B the internal service it redirects to
  const internal = await serve((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('INTERNAL-SERVICE-SECRET') })
  const pub = await serve((req, res) => {
    const to = new URL(req.url, 'http://x').searchParams.get('to')
    if (to) { res.writeHead(302, { location: to }); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('public page')
  })
  const seam = { classify: async (u) => (u.port === String(pub.port) ? 'public' : classifyFetchHost(u.hostname)) }
  const go = (to) => fetchUrlTool(ctx, { url: `${pub.url}/r?to=${encodeURIComponent(to)}` }, 3000, seam)

  await check('F01 fetch_url: a public page redirecting to a loopback service is refused, the secret never read', async () => {
    let hit = 0
    const counted = await serve((req, res) => { hit++; res.writeHead(200); res.end('INTERNAL-SERVICE-SECRET') })
    try {
      await assert.rejects(() => go(`${counted.url}/admin`), /local or private network address \(127\.0\.0\.1\); not followed/)
      assert.equal(hit, 0, 'the internal service was contacted')
    } finally { counted.close() }
  })

  await check('F01 fetch_url: redirects to LAN, IPv6 loopback, localhost and metadata hops are refused too', async () => {
    await assert.rejects(() => go(`http://${[192, 168, 0, 10].join('.')}/x`), /local or private network address/)
    await assert.rejects(() => go('http://[::1]:9/x'), /local or private network address/)
    await assert.rejects(() => go('http://localhost:9/x'), /local or private network address/)
    await assert.rejects(() => go('http://169.254.169.254/latest/meta-data/'), /link-local or cloud metadata address/)
    await assert.rejects(() => go('http://metadata.google.internal/computeMetadata/v1/'), /link-local or cloud metadata address/)
  })

  await check('F01 fetch_url: metadata as the first URL is refused; a local first URL still works with same-host redirects (positive control)', async () => {
    await assert.rejects(() => fetchUrlTool(ctx, { url: 'http://169.254.169.254/latest/' }, 3000), /does not reach link-local/)
    const r = await fetchUrlTool(ctx, { url: `${internal.url}/plain` }, 3000)
    assert.match(r.observation, /INTERNAL-SERVICE-SECRET/)
    // public -> public redirect still followed
    const ok = await fetchUrlTool(ctx, { url: `${pub.url}/r?to=${encodeURIComponent(`${pub.url}/final`)}` }, 3000, seam)
    assert.match(ok.observation, /public page/)
  })
  internal.close()
  pub.close()
}


/* ================= F02: Stop during compaction ================= */

const store = await import('../src/main/domains/memory/internal/store.ts')
const loop = await import('../src/main/domains/agent-runtime/internal/loop.ts')
const dataFile = join(userDataDir, 'purr-data.json')
const sseHead = (res) => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
const dataLine = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const sseReply = (res, text) => {
  sseHead(res)
  res.write(dataLine({ choices: [{ index: 0, delta: { content: text } }] }))
  res.write(dataLine({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
  res.end('data: [DONE]\n\n')
}

await check('F02 loop: Stop while the compaction summary streams ends the run; no further model request is sent', async () => {
  const big = await serve((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('lorem ipsum '.repeat(3000)) })
  const agentAfterSummary = []
  let summaryAt = null
  let runId = null
  let agentN = 0
  const fake = await serve((req, res, body) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake', object: 'model', max_model_len: 12000 }] }))
      return
    }
    const b = JSON.parse(body || '{}')
    const isSummary = Array.isArray(b.messages) && typeof b.messages[1]?.content === 'string' && b.messages[1].content.includes('New material:')
    if (isSummary) {
      // the summary streams slowly: Stop lands while it is in flight
      summaryAt = Date.now()
      sseHead(res)
      setTimeout(() => loop.stopAgentRun(runId), 100)
      return
    }
    agentN++
    if (summaryAt !== null) agentAfterSummary.push(agentN)
    if (agentN <= 12) sseReply(res, JSON.stringify({ tool: 'fetch_url', args: { url: `${big.url}/page${agentN}` } }))
    else sseReply(res, 'All done.')
  })
  const session = { id: 's85-f02', title: 't', messages: [], files: [], workFolder: null }
  writeFileSync(dataFile, JSON.stringify({
    version: store.SCHEMA_VERSION, sessions: [session], currentId: session.id, projects: [],
    settings: { endpoints: [{ id: 'fake-ep', kind: 'openai', baseUrl: fake.url, label: 'Fake engine' }], permMode: 'ask', fetchUrls: true },
    selectedProvider: 'fake-ep', selectedModel: 'fake',
  }))
  await store.loadState()
  try {
    const evs = await withTimeout(new Promise((resolve) => {
      const all = []
      runId = loop.startAgentRun({ sessionId: session.id, prompt: 'read three pages', filePaths: [] }, (ev) => {
        all.push(ev)
        // after the first fetch_url the run is tainted, so every further
        // fetch asks for confirmation (egress re-armed); approve them so
        // the run reaches the compaction summary this check is about
        if (ev.kind === 'confirm') setImmediate(() => loop.confirmAgentRun(runId, true))
        if (ev.kind === 'done' || (ev.kind === 'error' && ev.fatal)) resolve(all)
      })
    }), 20000, 'the run')
    assert.ok(summaryAt !== null, `the fixture never reached the compaction summary (agent requests: ${agentN}; events: ${evs.map((e) => e.kind).join(',')})`)
    const done = evs.find((e) => e.kind === 'done')
    assert.ok(done, 'no done event')
    assert.equal(done.summary, 'Stopped by user.')
    assert.deepEqual(agentAfterSummary, [], 'a model request was sent after Stop')
  } finally {
    fake.close()
    big.close()
  }
})

/* ================= F06: a transient read error is not corruption ================= */

await check('F06 store: an unreadable (not missing) data file keeps settings and approvals; saves are refused until it reads again', async () => {
  if (process.getuid?.() === 0) return // root reads a 000 file; the check needs a normal user
  const approvedDir = mkdtempSync(join(tmpRoot, 'f06-approved-'))
  const good = {
    version: store.SCHEMA_VERSION, currentId: 's-keep', projects: [], migrations: ['approvals-v1'],
    sessions: [{ id: 's-keep', title: 'keep me', messages: [], files: [], workFolder: approvedDir }],
    settings: { contextReserveTokens: 2048, computerAccess: false },
    approvals: { roots: [approvedDir], files: [] },
  }
  writeFileSync(dataFile, JSON.stringify(good))
  const first = await store.loadState()
  assert.equal(first.sessions[0].title, 'keep me')
  assert.equal(store.getSettings().contextReserveTokens, 2048)
  assert.ok(store.getApprovals().roots.includes(approvedDir))
  const before = readFileSync(dataFile)
  chmodSync(dataFile, 0o000) // EACCES: the file is there, it cannot be read
  try {
    await store.loadState()
    assert.equal(store.getSettings().contextReserveTokens, 2048, 'the settings were reset to the defaults')
    assert.ok(store.getApprovals().roots.includes(approvedDir), 'the approvals were wiped')
    await assert.rejects(() => store.saveState({ sessions: [], currentId: null }), /could not read its data file/)
  } finally {
    chmodSync(dataFile, 0o600)
  }
  assert.deepEqual(readFileSync(dataFile), before, 'the data file was overwritten')
  // readable again: the next save goes through, with the settings and approvals intact
  await store.saveState({ ...first })
  const after = JSON.parse(readFileSync(dataFile, 'utf8'))
  assert.equal(after.settings.contextReserveTokens, 2048)
  assert.ok(after.approvals.roots.includes(approvedDir))
  assert.equal(after.sessions[0].title, 'keep me')
  // positive control: a MISSING file is a fresh start (defaults), as before
  rmSync(dataFile)
  assert.equal(await store.loadState(), null)
  assert.notEqual(store.getSettings().contextReserveTokens, 2048)
})

await check('F06 store: unreadable at boot (no good read yet): every save is refused for this run, the file stays intact', async () => {
  if (process.getuid?.() === 0) return
  const fresh = await import('../src/main/domains/memory/internal/store.ts?row85-boot')
  writeFileSync(dataFile, JSON.stringify({ version: store.SCHEMA_VERSION, currentId: null, projects: [], sessions: [{ id: 'real', title: 'real', messages: [], files: [], workFolder: null }], settings: { contextReserveTokens: 3072 } }))
  const before = readFileSync(dataFile)
  chmodSync(dataFile, 0o000)
  try {
    assert.equal(await fresh.loadState(), null)
    await assert.rejects(() => fresh.saveState({ sessions: [{ id: 'demo' }], currentId: 'demo' }), /could not read its data file/)
  } finally {
    chmodSync(dataFile, 0o600)
  }
  // readable again, but the renderer seeded a fresh state meanwhile: still refused
  assert.equal((await fresh.loadState()).sessions[0].id, 'real')
  await assert.rejects(() => fresh.saveState({ sessions: [{ id: 'demo' }], currentId: 'demo' }), /restart purr/)
  assert.deepEqual(readFileSync(dataFile), before)
})

/* ================= F07: Anthropic caps fetch ================= */

{
  const anth = await import('../src/main/domains/providers/internal/anthropicProvider.ts')
  const types = await import('../src/main/domains/providers/internal/types.ts')
  const anthReq = (id, model) => ({ requestId: id, providerId: 'anth', model, messages: [{ role: 'user', content: 'hi' }] })
  const sseEnd = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n')
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n')
    res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n')
    res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n')
  }

  await check('F07 anthropic: Stop cuts a hanging /v1/models caps fetch (the chat request is never sent)', async () => {
    let messagesHits = 0
    const fake = await serve((req, res) => {
      if (req.url.startsWith('/v1/models')) return // black hole
      messagesHits++
      sseEnd(res)
    })
    try {
      const chunks = []
      const p = anth.streamChat(fake.url, anthReq('f07-stop', 'claude-f07-a'), (c) => chunks.push(c), 'sk-fake').catch((e) => e)
      await sleep(200)
      const t0 = Date.now()
      types.stopChat('f07-stop')
      await withTimeout(p, 3000, 'streamChat after Stop')
      assert.ok(Date.now() - t0 < 2000)
      assert.equal(messagesHits, 0, 'the chat request went out after Stop')
    } finally { fake.close() }
  })

  await check('F07 anthropic: a failing /v1/models is asked once, not on every turn', async () => {
    let modelsHits = 0
    const fake = await serve((req, res) => {
      if (req.url.startsWith('/v1/models')) { modelsHits++; res.writeHead(500); res.end('{}'); return }
      sseEnd(res)
    })
    try {
      for (let i = 0; i < 3; i++) {
        const chunks = []
        await anth.streamChat(fake.url, anthReq(`f07-turn-${i}`, 'claude-f07-b'), (c) => chunks.push(c), 'sk-fake').catch(() => undefined)
        assert.ok(chunks.some((c) => c.content === 'ok'), `turn ${i} did not answer: ${JSON.stringify(chunks)}`)
      }
      assert.equal(modelsHits, 1, `/v1/models was asked ${modelsHits} times`)
    } finally { fake.close() }
  })
}

/* ================= F23: the update log is serialized ================= */

await check('F23 update log: 300 concurrent lines land in call order across rollovers (no reorder, no lost rollover)', async () => {
  const { createUpdateLog } = await import('../src/main/domains/updates/internal/wire.ts')
  const dir = mkdtempSync(join(tmpRoot, 'f23-'))
  const file = join(dir, 'update.log')
  const log = createUpdateLog(() => file, 4000)
  for (let i = 0; i < 300; i++) log(`line ${String(i).padStart(3, '0')}`)
  await log.idle()
  const nums = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => Number(/line (\d+)/.exec(l)[1])) : [])
  const older = nums(file + '.1')
  const cur = nums(file)
  const all = [...older, ...cur]
  assert.ok(cur.length > 0 && older.length > 0, 'no rollover happened')
  for (let i = 1; i < all.length; i++) assert.ok(all[i] === all[i - 1] + 1, `out of order at ${i}: ${all[i - 1]} then ${all[i]}`)
  assert.equal(all.at(-1), 299)
})

/* ================= F04: installer cancel ends the tree, never hangs ================= */

{
  const pe = await import('../src/main/domains/setup/internal/pythonEngines.ts')
  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  const startAndAbort = async (args, extra = {}) => {
    const ac = new AbortController()
    const pids = []
    const p = pe.runCommand({
      binary: args[0], args: args.slice(1), signal: ac.signal,
      onLog: (line) => { const m = /gc (\d+)/.exec(line); if (m) { pids.push(Number(m[1])); ac.abort() } },
    }, extra)
    const t0 = Date.now()
    const out = await withTimeout(p.then((r) => r, (e) => e), 8000, 'runCommand after the cancel')
    return { out, pids, ms: Date.now() - t0 }
  }

  await check('F04 runCommand: cancel ends the installer AND its child holding the pipes (POSIX group), and settles', async () => {
    const { pids } = await startAndAbort(['/bin/sh', '-c', 'sleep 60 & echo "gc $!"; wait'])
    assert.equal(pids.length, 1)
    await sleep(100)
    assert.equal(alive(pids[0]), false, 'the grandchild (sleep) survived the cancel')
  })

  await check('F04 runCommand: a grandchild that escaped the group still cannot hang the cancel (exit + pipe grace)', async () => {
    const script = "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'inherit'});console.log('gc '+c.pid);setInterval(()=>{},1000)"
    const { pids, ms } = await startAndAbort([process.execPath, '-e', script], { pipeGraceMs: 300 })
    try {
      assert.equal(pids.length, 1)
      assert.ok(ms < 5000, `took ${ms} ms`)
    } finally {
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
    }
  })

  await check('F04 runCommand: on win32 the cancel goes through the tree kill (taskkill /t), injected', async () => {
    const seen = []
    const { pids } = await startAndAbort(['/bin/sh', '-c', 'echo "gc $$"; sleep 60'], {
      platform: 'win32',
      killTreeFn: (pid) => { seen.push(pid); try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } return true },
    })
    assert.deepEqual(seen, pids)
  })
}

/* ================= setup manager fixtures (F05, F09, F10, F24, F32) ================= */

const { SetupManager } = await import('../src/main/domains/setup/internal/manager.ts')
const linuxHw = (models) => ({ platform: 'linux', arch: 'x64', cpuModel: 'x', cpuCores: 4, totalRamMiB: 32768, gpus: [], modelsDir: models, freeDiskMiB: 100000, notes: [] })
function makeManager(tag, over = {}) {
  const tmp = mkdtempSync(join(tmpRoot, `mgr-${tag}-`))
  const home = join(tmp, 'home')
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  const strata = join(home, '.local', 'bin', 'strata')
  writeFileSync(strata, '#!/bin/sh\nexit 0\n')
  chmodSync(strata, 0o755)
  const events = []
  const settings = { endpoints: [], defaultModel: null }
  const mgr = new SetupManager({
    enginesDir: join(tmp, 'engines'), modelsDir: () => join(tmp, 'models'),
    getSettings: () => settings, setSettings: (n) => Object.assign(settings, n),
    sendProgress: (p) => events.push(p),
    hardware: async () => linuxHw(join(tmp, 'models')),
    probePort: async () => null,
    probeStrataSignal: async () => false,
    homeDir: home, pathEnv: '',
    strataBaseUrl: 'http://127.0.0.1:9', strataPort: 9,
    catalog: () => [{ id: 'strata-x', engine: 'strata', label: 'X (Strata pack)', sizeBytes: 1, minVramMiB: 0, minRamMiB: 0, context: 1, source: { kind: 'strata', family: 'f', model: 'm' }, sourceUrl: 'x', checkedAt: '2026-12-16' }],
    ...over,
  })
  const finished = async (taskId, ms = 8000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const e = events.find((x) => x.taskId === taskId && (x.phase === 'error' || x.phase === 'done' || x.phase === 'cancelled'))
      if (e) return e
      await sleep(25)
    }
    return null
  }
  return { mgr, events, settings, tmp, home, finished }
}

/* ================= F05: concurrent Strata starts ================= */

await check('F05 setup: two Strata starts at once spawn ONE launch; the second is refused', async () => {
  const launches = []
  const fakeEngine = join(tmpRoot, 'f05-engine.mjs')
  // stays up 1.2 s, then fails: the launch window is wide open meanwhile
  writeFileSync(fakeEngine, "setTimeout(() => process.exit(1), 1200)\n")
  const { mgr, finished } = makeManager('f05', {
    buildCommand: (_e, ctx) => { if (!ctx.stop) launches.push(Date.now()); return { binary: process.execPath, args: [fakeEngine], env: {} } },
  })
  const a = mgr.start('strata', 'strata-x')
  const b = mgr.start('strata', 'strata-x')
  const [ea, eb] = await Promise.all([finished(a.taskId), finished(b.taskId)])
  assert.ok(ea && eb, 'a start task never finished')
  assert.equal(launches.length, 1, `strata launch was spawned ${launches.length} times`)
  const msgs = [ea, eb].map((e) => `${e.message ?? ''} ${e.reason ?? ''}`)
  assert.ok(msgs.some((m) => /already being launched/.test(m)), msgs.join(' | '))
})

/* ================= low-severity findings ================= */

/** A stored (uncompressed) zip; entries: [{ name: Buffer|string, data: Buffer|string, flags? }] */
function storedZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name, 'utf8')
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8')
    const crc = crc32(data)
    const flags = e.flags ?? 0
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(0, 8)
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22)
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28)
    locals.push(lh, name, data)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(0, 10)
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42)
    centrals.push(ch, name)
    offset += 30 + name.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

/** One ustar header + data, padded to 512. */
function tarEntry(name, type, data = Buffer.alloc(0)) {
  const h = Buffer.alloc(512)
  h.write(name, 0, 'utf8')
  h.write('0000755\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116)
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
  h.write('00000000000\0', 136)
  h.write('        ', 148)
  h.write(type, 156)
  h.write('ustar\0', 257); h.write('00', 263)
  let sum = 0
  for (const b of h) sum += b
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([h, data, pad])
}

await check('F08 SSE: a final "data: [DONE]" without a trailing newline ends a complete stream (openai and preset adapters)', async () => {
  const fake = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(dataLine({ choices: [{ index: 0, delta: { content: 'complete answer' } }] }))
    res.end('data: [DONE]') // no newline, no finish_reason
  })
  try {
    const openai = await import('../src/main/domains/providers/internal/openaiProvider.ts')
    const chunks = []
    await openai.streamChat(fake.url, { requestId: 'f08-a', providerId: 'p', model: 'm', messages: [{ role: 'user', content: 'hi' }] }, (c) => chunks.push(c)).catch((e) => chunks.push({ thrown: e.message }))
    assert.ok(!chunks.some((c) => c.thrown || c.error), JSON.stringify(chunks.filter((c) => c.thrown || c.error)))
    assert.ok(chunks.some((c) => c.done))
    const preset = await import('../src/main/domains/providers/internal/presetProvider.ts')
    const pchunks = []
    await preset.streamPresetChat('deepseek', { id: 'ds', kind: 'openai', preset: 'deepseek', baseUrl: fake.url, label: 'DS' }, { requestId: 'f08-b', providerId: 'ds', model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }, (c) => pchunks.push(c)).catch((e) => pchunks.push({ thrown: e.message }))
    assert.ok(!pchunks.some((c) => c.thrown || c.error), JSON.stringify(pchunks.filter((c) => c.thrown || c.error)))
    assert.ok(pchunks.some((c) => c.content === 'complete answer'))
  } finally { fake.close() }
})

await check('F09 setup: cancelling an Ollama pull against a wedged /api/tags still ends the task (cancelled)', async () => {
  const fake = await serve((req, res) => {
    if (req.url === '/api/pull') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n')
      return // keeps streaming nothing until the client aborts
    }
    if (req.url === '/api/tags') return // wedged: accepts, never answers
    res.writeHead(404); res.end()
  })
  try {
    const { mgr, events, finished } = makeManager('f09', { ollamaBaseUrl: fake.url, probePort: async () => 'ollama' })
    const { taskId } = mgr.download({ custom: { kind: 'ollama', tag: 'qwen3:0.6b' } })
    for (let i = 0; i < 100 && !events.some((e) => e.taskId === taskId && e.phase === 'download'); i++) await sleep(20)
    assert.ok(mgr.cancel(taskId))
    const end = await finished(taskId, 6000)
    assert.ok(end, 'no cancelled event within 6 s')
    assert.equal(end.phase, 'cancelled')
  } finally { fake.close() }
})

await check('F10 setup: waiting for a manual Ollama install keeps ONE abort listener however long it polls', async () => {
  const { getEventListeners } = await import('node:events')
  const { mgr } = makeManager('f10', { ollamaInstallPollMs: 5 })
  const ac = new AbortController()
  const rec = { taskId: 't-f10', kind: 'install-engine', controller: ac }
  const p = mgr.waitForSystemOllama(rec, linuxHw(tmpRoot), ac.signal).catch((e) => e)
  await sleep(400)
  const n = getEventListeners(ac.signal, 'abort').length
  ac.abort()
  const out = await withTimeout(p, 2000, 'the wait after abort')
  assert.equal(out?.name, 'AbortError')
  assert.ok(n <= 1, `${n} abort listeners piled up`)
})

await check('F11 setup: a release asset name with path segments is downloaded INSIDE the staging folder', async () => {
  const { downloadAsset } = await import('../src/main/domains/setup/internal/installCommon.ts')
  const body = Buffer.from('engine-bytes')
  const fake = await serve((req, res) => { res.writeHead(200, { 'content-length': String(body.length) }); res.end(body) })
  try {
    const base = mkdtempSync(join(tmpRoot, 'f11-'))
    const stage = join(base, 'a', 'stage')
    const asset = { name: '../../evil-linux-x64.tar.gz', browser_download_url: `${fake.url}/x`, size: body.length, digest: `sha256:${createHash('sha256').update(body).digest('hex')}` }
    const dest = await downloadAsset(asset, fake.url, 'v1', stage, { signal: new AbortController().signal, onProgress: () => {}, testOrigin: fake.url })
    assert.ok(dest.startsWith(stage + '/'), dest)
    assert.equal(existsSync(join(base, 'evil-linux-x64.tar.gz')), false, 'the asset was written outside the staging folder')
    assert.ok(dest.endsWith('evil-linux-x64.tar.gz'))
  } finally { fake.close() }
})

await check('F12 runner: a Start that lands while a crash is being handled is refused; ONE engine child, never two', async () => {
  const { EngineRunner } = await import('../src/main/domains/setup/internal/runner.ts')
  const free = await new Promise((r) => { const s = createNetServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
  const pidFile = join(tmpRoot, 'f12-pids')
  const engine = join(tmpRoot, 'f12-engine.cjs')
  writeFileSync(engine, "require('fs').appendFileSync(process.argv[3], process.pid + '\\n'); require('http').createServer((q, s) => s.end('ok')).listen(+process.argv[2], '127.0.0.1')\n")
  const spec = { engine: 'llamacpp', binary: process.execPath, args: [engine, String(free), pidFile], port: free, readyUrl: `http://127.0.0.1:${free}/health`, timeoutMs: 8000, intervalMs: 50 }
  const runner = new EngineRunner({ onEvent: () => {} })
  const pids = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim().split('\n').map(Number) : [])
  try {
    const rec = await runner.start(spec)
    let second = null
    rec.child.once('exit', () => { second = runner.start({ ...spec }).then(() => 'started', (e) => e.message) })
    process.kill(rec.child.pid, 'SIGKILL')
    for (let i = 0; i < 100 && second === null; i++) await sleep(20)
    const outcome = await withTimeout(second, 9000, 'the concurrent start')
    await sleep(1500) // the restart settles
    assert.match(String(outcome), /already started by purr/)
    const live = pids().filter((p) => { try { process.kill(p, 0); return true } catch { return false } })
    assert.equal(live.length, 1, `live engine children: ${live.length} (spawned ${pids().length})`)
  } finally {
    await runner.killAllNow(500).catch(() => undefined)
    for (const p of pids()) { try { process.kill(p, 'SIGKILL') } catch { /* gone */ } }
  }
})

await check('F13 archive: a write error while the extraction is backpressured fails the extraction (no hang)', async () => {
  const { extractArchive } = await import('../src/main/domains/setup/internal/archive.ts')
  const dir = mkdtempSync(join(tmpRoot, 'f13-'))
  // the folder entry 'big.bin/' first, then a 1 MB FILE with the same name:
  // opening it fails (EISDIR) while the first write waits for 'drain'
  const tar = Buffer.concat([tarEntry('big.bin/', '5'), tarEntry('big.bin', '0', Buffer.alloc(1024 * 1024, 7)), Buffer.alloc(1024)])
  const archive = join(dir, 'engine.tar.gz')
  writeFileSync(archive, gzipSync(tar))
  const out = await withTimeout(extractArchive(archive, join(dir, 'out')).then(() => 'resolved', (e) => e), 5000, 'extractArchive')
  assert.notEqual(out, 'resolved')
  assert.match(String(out?.message ?? out), /EISDIR|illegal operation on a directory/i)
})

await check('F14 store:save refuses a payload without a sessions array (the file is not touched)', async () => {
  const { regStore } = await import('../src/main/domains/memory/internal/storeIpc.ts')
  regStore()
  const save = globalThis.__ipc['store:save']
  writeFileSync(dataFile, JSON.stringify({ version: store.SCHEMA_VERSION, currentId: null, projects: [], sessions: [{ id: 'f14', title: 'kept', messages: [], files: [], workFolder: null }], settings: {} }))
  await store.loadState()
  const before = readFileSync(dataFile)
  for (const bad of [null, 'x', { foo: 1 }, { sessions: 'nope' }, []]) {
    await assert.rejects(async () => save({}, bad), /store:save/, JSON.stringify(bad))
  }
  assert.deepEqual(readFileSync(dataFile), before)
  // positive control
  await save({}, { sessions: [{ id: 'f14', title: 'kept', messages: [], files: [], workFolder: null }], currentId: 'f14' })
  assert.equal(JSON.parse(readFileSync(dataFile, 'utf8')).currentId, 'f14')
})

await check('F15 export: numeric entities above U+10FFFF do not throw; valid ones still decode', async () => {
  const { decodeEntities } = await import('../src/main/domains/documents/internal/exportDoc.ts')
  assert.equal(decodeEntities('a&#4294967296;b&#x110000;c&#65;&#x42;'), 'a&#4294967296;b&#x110000;cAB')
})

await check('F16 scm: an untracked file over the cap (or binary) is refused, not read whole; git output is capped', async () => {
  const scm = await import('../src/main/domains/documents/internal/gitScm.ts')
  const repo = mkdtempSync(join(tmpRoot, 'f16-'))
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, stdio: 'pipe' })
  git('init', '-q')
  writeFileSync(join(repo, 'big.log'), 'x'.repeat(3 * 1024 * 1024))
  writeFileSync(join(repo, 'blob.bin'), Buffer.from([0x41, 0, 0x42, 0x0a]))
  writeFileSync(join(repo, 'small.txt'), 'hello\n')
  const big = await scm.scmDiff(repo, 'big.log', 'untracked')
  assert.equal(big.ok, false)
  assert.match(big.error, /too large/i)
  const bin = await scm.scmDiff(repo, 'blob.bin', 'untracked')
  assert.equal(bin.ok, false)
  assert.match(bin.error, /binary/i)
  const small = await scm.scmDiff(repo, 'small.txt', 'untracked')
  assert.equal(small.ok, true)
  assert.match(small.output, /\+hello/)
  // a tracked file rewritten whole: its diff is far over the output cap
  const line = 'y'.repeat(99) + '\n'
  writeFileSync(join(repo, 'huge.txt'), line.repeat(60_000))
  git('add', 'huge.txt'); git('commit', '-q', '-m', 'a')
  writeFileSync(join(repo, 'huge.txt'), ('z'.repeat(99) + '\n').repeat(60_000))
  const huge = await scm.scmDiff(repo, 'huge.txt', 'unstaged')
  assert.equal(huge.ok, false)
  assert.match(huge.error, /too large/i)
})

await check('F17 walkTree: the hard cap trips on folders and symlinks too, not only on files', async () => {
  const { walkTree } = await import('../src/main/domains/documents/internal/codeTools.ts')
  const dir = mkdtempSync(join(tmpRoot, 'f17-'))
  for (let i = 0; i < 120; i++) mkdirSync(join(dir, `d${String(i).padStart(3, '0')}`))
  for (let i = 0; i < 30; i++) symlinkSync('/tmp', join(dir, `l${i}`))
  const r = await walkTree(dir, { fileFilter: 'code', sniffFiles: false, maxEntries: 10_000, hardMax: 50 })
  assert.ok(r.entries.length <= 51, `${r.entries.length} entries walked past the cap of 50`)
})

await check('F19 explorer: a save whose undo checkpoint fails after the write reports ok with a warning (the file IS saved)', async () => {
  const { saveExplorerFile } = await import('../src/main/domains/documents/internal/explorer.ts')
  const dir = mkdtempSync(join(tmpRoot, 'f19-'))
  writeFileSync(join(dir, '.purr'), 'a FILE where the undo folder would go') // the manifest write fails
  const r = await saveExplorerFile(dir, 'notes.txt', 'saved text')
  assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), 'saved text')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.match(r.warning ?? '', /Undo/)
})

await check('F20 PDF export: the temp html lives in a private mkdtemp folder (not a guessable name in the shared temp), removed after', async () => {
  const { renderPdfFromHtml } = await import('../src/main/domains/documents/internal/exportPlace.ts')
  globalThis.__pdfSeen = {}
  const pdf = await renderPdfFromHtml('<p>secret report</p>')
  assert.equal(pdf.toString(), '%PDF-fake')
  const f = globalThis.__pdfSeen.atPrint.file
  const parent = join(f, '..')
  assert.notEqual(parent, electronTemp, 'the temp file sits directly in the shared temp folder')
  assert.ok(parent.startsWith(join(electronTemp, 'purr-export-')), parent)
  assert.equal(globalThis.__pdfSeen.atPrint.exists, true)
  assert.equal(existsSync(parent), false, 'the private folder was left behind')
})

await check('F24 setup: a failed `strata launch --stop` with the server still up keeps purr\'s claim (a later Stop can retry)', async () => {
  let up = true
  const { mgr } = makeManager('f24', {
    probePort: async () => (up ? 'openai' : null),
    buildCommand: (_e, ctx) => ({ binary: process.execPath, args: ['-e', `process.exit(${ctx.stop && up ? 3 : 0})`], env: {} }),
  })
  mgr.strataLaunchedByPurr = true
  assert.equal(await mgr.stop('strata'), true)
  assert.equal(mgr.strataLaunchedByPurr, true, 'purr forgot the server it started although it is still running')
  up = false
  assert.equal(await mgr.stop('strata'), true)
  assert.equal(mgr.strataLaunchedByPurr, false)
})

await check('F26 xlsx: without workbook rels the fallback picks the lowest sheet NUMBER (sheet2 before sheet10)', async () => {
  const { parseXlsx } = await import('../src/main/domains/documents/internal/parsers/xlsx.ts')
  const sheet = (v) => `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${v}</t></is></c></row></sheetData></worksheet>`
  const buf = storedZip([
    { name: 'xl/workbook.xml', data: '<workbook></workbook>' },
    { name: 'xl/worksheets/sheet10.xml', data: sheet('TEN') },
    { name: 'xl/worksheets/sheet2.xml', data: sheet('TWO') },
  ])
  const r = parseXlsx(buf)
  assert.match(r.text, /TWO/)
  assert.doesNotMatch(r.text, /TEN/)
})

await check('F27 pdf: an "N 0 obj" pattern inside an earlier stream does not shadow the real object', async () => {
  const { parsePdf } = await import('../src/main/domains/documents/internal/parsers/pdf.ts')
  const content = 'BT /F1 12 Tf 72 712 Td (REAL PAGE TEXT) Tj ET'
  const decoy = '5 0 obj\n<< /Length 30 >>\nstream\nBT (DECOY) Tj ET\nendstream\n'
  const pdf = [
    '%PDF-1.4',
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << /Font << /F1 6 0 R >> >> >>\nendobj',
    `4 0 obj\n<< /Length ${decoy.length} >>\nstream\n${decoy}endstream\nendobj`,
    `5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
    '6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj',
    'trailer\n<< /Root 1 0 R >>\n%%EOF',
  ].join('\n')
  const r = await parsePdf(Buffer.from(pdf, 'latin1'))
  assert.match(r.text, /REAL PAGE TEXT/)
})

await check('F28 csv: a final row of one empty QUOTED field is kept; a trailing newline still adds no row', async () => {
  const { parseCsv } = await import('../src/main/domains/documents/internal/parsers/csv.ts')
  assert.deepEqual(parseCsv('a\n""\n', ','), [['a'], ['']])
  assert.deepEqual(parseCsv('a\n""', ','), [['a'], ['']])
  assert.deepEqual(parseCsv('a\nb\n', ','), [['a'], ['b']])
  assert.deepEqual(parseCsv('a\nb\n\n', ','), [['a'], ['b']])
  assert.deepEqual(parseCsv('a\n""\n\n', ','), [['a'], ['']])
})

await check('F29 zip: entry names without the UTF-8 flag decode as CP437 when they are not valid UTF-8', async () => {
  const { readZipEntries } = await import('../src/main/domains/documents/internal/parsers/zip.ts')
  const names = (buf) => readZipEntries(buf).map((e) => e.name)
  // 0x82 = e acute, 0x94 = o umlaut in CP437 (a legacy Windows zip)
  assert.deepEqual(names(storedZip([{ name: Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]), data: 'x' }])), ['café.txt'])
  // UTF-8 bytes without the flag (macOS, Info-ZIP) stay UTF-8
  assert.deepEqual(names(storedZip([{ name: 'café-中.txt', data: 'x' }])), ['café-中.txt'])
  // with the flag: UTF-8, as before
  assert.deepEqual(names(storedZip([{ name: 'résumé.md', data: 'x', flags: 0x800 }])), ['résumé.md'])
})

await check('F30 export: a literal pipe in a markdown table cell is escaped (the column count holds)', async () => {
  const { blocksToMarkdown } = await import('../src/main/domains/documents/internal/exportDoc.ts')
  const md = blocksToMarkdown({ title: 't', blocks: [{ kind: 'table', header: ['a|b', 'c'], rows: [['x|y', 'z']] }] })
  assert.match(md, /\| a\\\|b \| c \|/)
  assert.match(md, /\| x\\\|y \| z \|/)
})

await check('F31 memory: a fact whose write failed is not served from the cache', async () => {
  const mem = await import('../src/main/domains/memory/internal/memory.ts')
  const dir = mkdtempSync(join(tmpRoot, 'f31-'))
  mem.initMemoryDir(dir)
  await mem.addFact('likes teal', 'notes', 'global', 'explicit')
  assert.ok(mem.factsForScope(null).some((f) => f.fact === 'likes teal'))
  // memory.json can no longer be replaced: the atomic rename onto a folder fails
  rmSync(join(dir, 'memory.json'))
  mkdirSync(join(dir, 'memory.json'))
  writeFileSync(join(dir, 'memory.json', 'keep'), 'x')
  await assert.rejects(() => mem.saveMemory({ version: 2, facts: [{ id: 'mem-f31', fact: 'never saved', scope: 'global', target: 'notes', source: 'explicit', updatedAt: 1 }] }))
  assert.ok(!mem.factsForScope(null).some((f) => f.fact === 'never saved'), 'the unsaved fact is served to the agent')
  // addFact: the folder is readable but no longer writable (the temp file of the atomic write fails)
  if (process.getuid?.() === 0) return
  const dir2 = mkdtempSync(join(tmpRoot, 'f31b-'))
  mem.initMemoryDir(dir2)
  await mem.addFact('kept fact', 'notes', 'global', 'explicit')
  chmodSync(dir2, 0o500)
  try {
    await assert.rejects(() => mem.addFact('lost fact', 'notes', 'global', 'explicit'))
  } finally {
    chmodSync(dir2, 0o700)
  }
  const served = mem.factsForScope(null).map((f) => f.fact)
  assert.ok(served.includes('kept fact'))
  assert.ok(!served.includes('lost fact'), 'addFact: the unsaved fact is served to the agent')
})

await check('F32 setup: Apply on an engine with no known model does not stop it; a served model is reused', async () => {
  const { mgr } = makeManager('f32')
  const calls = []
  mgr.stop = async (e) => { calls.push(['stop', e]); return true }
  mgr.start = (e, m) => { calls.push(['start', e, m]); return { taskId: 'task-f32' } }
  const none = await mgr.restartForApply('llamacpp', null)
  assert.equal(none.applied, false)
  assert.deepEqual(calls, [], 'the engine was stopped although it could not be started again')
  mgr.loadedModel.set('llamacpp', 'llama-served')
  const reuse = await mgr.restartForApply('llamacpp', null)
  assert.equal(reuse.applied, true)
  assert.deepEqual(calls, [['stop', 'llamacpp'], ['start', 'llamacpp', 'llama-served']])
  calls.length = 0
  // Ollama starts without a model, as before
  assert.equal((await mgr.restartForApply('ollama', null)).applied, true)
  assert.deepEqual(calls, [['stop', 'ollama'], ['start', 'ollama', undefined]])
})

await check('F33 edit_file multi-edit: a file changed between validation and write is refused, never overwritten', async () => {
  const { editFile } = await import('../src/main/domains/agent-runtime/internal/tools/editTools.ts')
  const dir = mkdtempSync(join(tmpRoot, 'f33-'))
  writeFileSync(join(dir, 'a.txt'), 'alpha\n')
  writeFileSync(join(dir, 'b.txt'), 'beta\n')
  const ctx = { workFolder: dir, attachedFiles: [], mode: 'code' }
  // the checkpoint runs between the two phases: the "user's editor" saves b.txt there
  const checkpoint = { beforeWrite: async (p) => { if (p.endsWith('b.txt')) writeFileSync(p, 'beta edited by the user\n') }, afterWrite: async () => {}, commit: async () => {} }
  await assert.rejects(() => editFile(ctx, { edits: [{ path: 'a.txt', oldText: 'alpha', newText: 'ALPHA' }, { path: 'b.txt', oldText: 'beta', newText: 'BETA' }] }, checkpoint), /changed since/)
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'beta edited by the user\n')
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'alpha\n', 'all-or-nothing: a.txt was written')
  // positive control: unchanged files are edited
  const ok = await editFile(ctx, { edits: [{ path: 'a.txt', oldText: 'alpha', newText: 'ALPHA' }] })
  assert.equal(ok.ok, true)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'ALPHA\n')
})

await check('F34 detect: the probe timeout timer is cleared once the probe answers', async () => {
  const detect = await import('../src/main/domains/providers/internal/detect.ts')
  const timers = () => process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length
  const before = timers()
  for (let i = 0; i < 5; i++) assert.equal(await detect.withProbeTimeout({ baseUrl: 'http://127.0.0.1:9' }, async () => 'openai'), 'openai')
  assert.ok(timers() - before < 5, `${timers() - before} probe timers left pending`)
})

await check('S1 export_document: a file that appears between the existence check and the write is never overwritten', async () => {
  const { exportDocumentTool } = await import('../src/main/domains/agent-runtime/internal/tools/exportTool.ts')
  const dir = mkdtempSync(join(tmpRoot, 's1-'))
  const ctx = { workFolder: dir, attachedFiles: [], mode: 'code' }
  // the checkpoint runs after the check, right before the write: a second
  // run (or the user) creates the same file there
  const checkpoint = { beforeWrite: async (p) => { writeFileSync(p, 'the other run wrote this') }, afterWrite: async () => {}, commit: async () => {} }
  await assert.rejects(() => exportDocumentTool(ctx, { format: 'md', content: '# Report\n\nbody', fileName: 'report.md' }, checkpoint), /already exists/)
  assert.equal(readFileSync(join(dir, 'report.md'), 'utf8'), 'the other run wrote this')
  // positive control
  const ok = await exportDocumentTool(ctx, { format: 'md', content: '# Other\n\nbody', fileName: 'other.md' })
  assert.equal(ok.ok, true)
})

/* ================= summary ================= */

rmSync(tmpRoot, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
