#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 59 part 1 (track A): the remaining secrets live only in main, the
 * same shape as the endpoint API keys of row 57 part 5b.
 *
 *   59/1a  a Hugging Face token and MCP env / header values stored before
 *          row 59 (migration) are still in main and on disk, and still work:
 *          a custom HF download sends the token (loopback fake that 401s
 *          without it), a stdio MCP fake that exits without its env value and
 *          an http MCP fake that 401s without its header both connect.
 *   59/1b  no renderer payload carries a seeded secret (deep scan of
 *          settings:get, settings:set's answer, store:get, mcp:status and the
 *          setup progress events); the renderer sees hasHfToken and, per MCP
 *          server, envSet / headersSet (names with set: true, no value).
 *   59/1c  a round trip from the renderer view keeps every stored value;
 *          Replace sends a new value once (merged; a running MCP session is
 *          restarted with it), Remove clears only what it names; no answer
 *          carries a value; hasHfToken / envSet / clear* never reach the file.
 *   59/1d  the target rule: stored MCP values stay on a rename and an http
 *          path change, are dropped on another command, args, transport or
 *          URL origin, and never pass to another id.
 *   59/1e  the renderer never reads a value (source checks) and shows 'set'
 *          with Replace / Remove.
 *
 * Temporary directories, loopback fakes on ephemeral ports and the repo's own
 * MCP fakes only; no real network, no real token, the owner's profile is
 * never read. The electron stub records the IPC handlers so the real
 * handlers of storeIpc / extensionsIpc are called. Zero dependencies.
 * Run: node scripts/test-secrets-main-only.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row59a-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })

const HF_SEEDED = 'hf_row59_seeded_token_5d2e71'
const HF_NEW = 'hf_row59_new_token_b40c11'
const ENV_SEEDED = 'row59-env-seeded-value-91af'
const ENV_NEW = 'row59-env-new-value-3c7d'
const PLAIN_SEEDED = 'row59-plain-seeded-value-0e44'
const HDR_SEEDED = 'row59-header-seeded-value-a8b2'
const SECRETS = [HF_SEEDED, HF_NEW, ENV_SEEDED, ENV_NEW, PLAIN_SEEDED, HDR_SEEDED]
const sha = (v) => createHash('sha256').update(v).digest('hex')

const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
globalThis.__row59Handlers = globalThis.__row59Handlers ?? new Map()
export const ipcMain = { handle: (c, f) => { globalThis.__row59Handlers.set(c, f) }, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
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
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const servers = []
const children = []
let mcpManager = null
async function cleanup() {
  try { await mcpManager?.shutdownAll() } catch { /* n/a */ }
  for (const c of children) { try { c.kill('SIGTERM') } catch { /* n/a */ } }
  for (const s of servers) { try { s.closeAllConnections?.(); s.close() } catch { /* n/a */ } }
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* n/a */ }
}
const root = fileURLToPath(new URL('..', import.meta.url))
const src = (p) => readFileSync(join(root, p), 'utf8')
/** the seeded strings found anywhere in a payload */
const leaks = (obj) => SECRETS.filter((s) => JSON.stringify(obj ?? null).includes(s))
const fileText = () => readFileSync(join(userDataDir, 'purr-data.json'), 'utf8')

/* ---------------- fakes ---------------- */

// the http MCP fake (the repo's own), spawned here with the header it requires
const httpFake = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [join(root, 'scripts', 'fake-mcp-http.mjs')], {
    env: { ...process.env, FAKE_MCP_REQUIRE_HEADER: `X-Fix-Token:${HDR_SEEDED}` },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  children.push(child)
  let buf = ''
  child.stdout.on('data', (d) => {
    buf += String(d)
    const m = /PURR_FAKE_READY mcp-http (\d+)/.exec(buf)
    if (m) resolve({ url: `http://127.0.0.1:${m[1]}` })
  })
  child.on('exit', () => reject(new Error('the http MCP fake exited')))
  setTimeout(() => reject(new Error('the http MCP fake did not start')), 10000)
})

// a gated Hugging Face fake: tree API and resolve both 401 without the token
const hfBytes = Buffer.from('row59-gated-model-bytes')
const hfFake = await new Promise((resolve) => {
  const seen = []
  const srv = createServer((req, res) => {
    const auth = req.headers.authorization ?? ''
    seen.push({ url: req.url, auth })
    if (auth !== `Bearer ${HF_SEEDED}` && auth !== `Bearer ${HF_NEW}`) {
      res.writeHead(401).end()
      return
    }
    if (req.url === '/api/models/fx/gated/tree/main') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([{ type: 'file', path: 'g.gguf', size: hfBytes.length, lfs: { oid: sha(hfBytes), size: hfBytes.length } }]))
      return
    }
    if (req.url === '/fx/gated/resolve/main/g.gguf') {
      res.writeHead(200, { 'content-length': String(hfBytes.length) })
      res.end(hfBytes)
      return
    }
    res.writeHead(404).end()
  })
  servers.push(srv)
  srv.listen(0, '127.0.0.1', () => resolve({ origin: `http://127.0.0.1:${srv.address().port}`, seen }))
})

const fakeModern = join(root, 'scripts', 'fake-mcp-modern.mjs')
const stdioArgs = [fakeModern, 'default', `--require-env-sha256=FIX_TOKEN:${sha(ENV_SEEDED)}`]

// the profile written by an older purr (migration): secrets in the file
writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
  version: 3,
  theme: 'dark',
  selectedModel: null,
  currentId: 's-1',
  sessions: [{ id: 's-1', title: 'old', files: [], messages: [], workFolder: null }],
  settings: {
    hfToken: HF_SEEDED,
    mcpServers: [
      { id: 'mcp-row59-env', name: 'envfix', transport: 'stdio', command: process.execPath, args: stdioArgs, env: { FIX_TOKEN: ENV_SEEDED, PLAIN: PLAIN_SEEDED }, enabled: true, trusted: false, enabledTools: ['echo'] },
      { id: 'mcp-row59-hdr', name: 'hdrfix', transport: 'http', url: `${httpFake.url}/mcp`, headers: { 'X-Fix-Token': HDR_SEEDED }, enabled: true, trusted: false, enabledTools: ['echo'] },
    ],
  },
  projects: [],
}))

const store = await import('../src/main/domains/memory/internal/store.ts')
const { regSettings, regStore } = await import('../src/main/domains/memory/internal/storeIpc.ts')
const { regMcp } = await import('../src/main/domains/extensions/internal/extensionsIpc.ts')
mcpManager = await import('../src/main/domains/extensions/internal/mcp/manager.ts')
const { SetupManager } = await import('../src/main/domains/setup/internal/manager.ts')
const settingsShared = await import('../src/shared/settings.ts')
const H = globalThis.__row59Handlers
regSettings()
regStore()
regMcp()
const invoke = (ch, ...args) => H.get(ch)({ sender: { id: 1, isDestroyed: () => true, send: () => {} } }, ...args)
await store.loadState()

/** mcp:status until every named server reports `connected` as wanted */
async function statusUntil(want, ms = 15000) {
  const t0 = Date.now()
  let st = []
  while (Date.now() - t0 < ms) {
    st = await invoke('mcp:status')
    if (Object.entries(want).every(([name, on]) => st.find((s) => s.name === name)?.connected === on)) return st
    await sleep(150)
  }
  return st
}

try {
  /* ======================================================= 59/1a migration */

  await check('59/1a: the values stored before row 59 are still in main and in the file (positive control)', () => {
    const s = store.getSettings()
    assert.equal(s.hfToken, HF_SEEDED)
    assert.deepEqual(s.mcpServers[0].env, { FIX_TOKEN: ENV_SEEDED, PLAIN: PLAIN_SEEDED })
    assert.deepEqual(s.mcpServers[1].headers, { 'X-Fix-Token': HDR_SEEDED })
    for (const v of [HF_SEEDED, ENV_SEEDED, PLAIN_SEEDED, HDR_SEEDED]) assert.ok(fileText().includes(v), `${v} not in the file`)
  })

  await check('59/1a: MCP servers that need their env value / header connect: main resolves them (mcp:status)', async () => {
    const st = await statusUntil({ envfix: true, hdrfix: true })
    assert.equal(st.find((s) => s.name === 'envfix')?.connected, true, JSON.stringify(st.find((s) => s.name === 'envfix')))
    assert.equal(st.find((s) => s.name === 'hdrfix')?.connected, true, JSON.stringify(st.find((s) => s.name === 'hdrfix')))
    assert.ok(st.every((s) => s.tools.some((t) => t.name === 'echo')))
    // a run calls them too
    const tools = await mcpManager.getRunTools(store.getSettings().mcpServers)
    for (const t of tools) {
      const r = await mcpManager.executeMcpCall(t, { text: 'hi59' })
      assert.equal(r.ok, true, `${t.name}: ${r.observation}`)
      assert.match(r.observation, /echo: hi59/)
    }
    assert.equal(tools.length, 2)
  })

  await check('59/1a: negative controls: the same fakes refuse without the value (the requirement is real)', async () => {
    const { syncServers, getStatus } = mcpManager
    const bare = [
      { id: 'mcp-row59-bare-env', name: 'bareenv', transport: 'stdio', command: process.execPath, args: stdioArgs, env: {}, enabled: true, trusted: false, enabledTools: [] },
      { id: 'mcp-row59-bare-hdr', name: 'barehdr', transport: 'http', url: `${httpFake.url}/mcp`, headers: {}, enabled: true, trusted: false, enabledTools: [] },
    ]
    await syncServers([...store.getSettings().mcpServers, ...bare])
    const st = await getStatus([...store.getSettings().mcpServers, ...bare])
    assert.equal(st.find((s) => s.name === 'bareenv')?.connected, false)
    assert.equal(st.find((s) => s.name === 'barehdr')?.connected, false)
    await syncServers(store.getSettings().mcpServers)
  })

  await check('59/1a: a custom Hugging Face download sends the stored token (resolved in main); no progress event carries it', async () => {
    const modelsDir = join(tmpRoot, 'models')
    mkdirSync(modelsDir, { recursive: true })
    const events = []
    const mgr = new SetupManager({
      enginesDir: join(tmpRoot, 'engines'),
      modelsDir: () => modelsDir,
      getSettings: store.getSettings,
      setSettings: (n) => store.setSettings(n),
      sendProgress: (p) => events.push(p),
      catalog: () => [],
      probePort: async () => null,
      testOrigin: hfFake.origin,
    })
    const { taskId } = mgr.download({ custom: { kind: 'hf', repo: 'fx/gated', file: 'g.gguf', sha256: '' } })
    const t0 = Date.now()
    while (Date.now() - t0 < 10000 && !events.some((e) => e.taskId === taskId && (e.phase === 'done' || e.phase === 'error'))) await sleep(25)
    const end = events.find((e) => e.taskId === taskId && (e.phase === 'done' || e.phase === 'error'))
    assert.equal(end?.phase, 'done', JSON.stringify(end))
    assert.deepEqual(readFileSync(join(modelsDir, 'g.gguf')), hfBytes)
    assert.ok(hfFake.seen.some((s) => s.auth === `Bearer ${HF_SEEDED}`), 'the token was not sent')
    assert.deepEqual(leaks(events), [], 'a progress event carries the token')
    mgr.stopEnginesNow()
  })

  /* ======================================================= 59/1b deep scan */

  await check('59/1b: settings:get, store:get and mcp:status carry no value (deep scan); flags instead', async () => {
    const s = await invoke('settings:get')
    assert.deepEqual(leaks(s), [], 'settings:get leaks')
    assert.equal(s.hfToken, '')
    assert.equal(s.hasHfToken, true)
    const env = s.mcpServers.find((c) => c.id === 'mcp-row59-env')
    const hdr = s.mcpServers.find((c) => c.id === 'mcp-row59-hdr')
    assert.deepEqual(env.envSet, [{ name: 'FIX_TOKEN', set: true }, { name: 'PLAIN', set: true }])
    assert.deepEqual(hdr.headersSet, [{ name: 'X-Fix-Token', set: true }])
    assert.ok(!('env' in env) && !('headers' in env) && !('env' in hdr) && !('headers' in hdr), 'env / headers maps reach the renderer')
    const st = await invoke('store:get')
    assert.deepEqual(leaks(st), [], 'store:get leaks')
    assert.equal(st.settings.hasHfToken, true)
    assert.deepEqual(leaks(await invoke('mcp:status')), [], 'mcp:status leaks')
  })

  /* ======================================================= 59/1c round trips */

  await check('59/1c: a settings:set round trip from the renderer view keeps every stored value; its answer carries none', async () => {
    const view = await invoke('settings:get')
    const back = await invoke('settings:set', { ...view, maxSteps: 9 })
    assert.deepEqual(leaks(back), [])
    assert.equal(back.hasHfToken, true)
    const s = store.getSettings()
    assert.equal(s.maxSteps, 9)
    assert.equal(s.hfToken, HF_SEEDED)
    assert.deepEqual(s.mcpServers[0].env, { FIX_TOKEN: ENV_SEEDED, PLAIN: PLAIN_SEEDED })
    assert.deepEqual(s.mcpServers[1].headers, { 'X-Fix-Token': HDR_SEEDED })
    const f = fileText()
    for (const k of ['"hasHfToken"', '"clearHfToken"', '"envSet"', '"headersSet"', '"clearEnv"', '"clearHeaders"']) assert.ok(!f.includes(k), `${k} reached the file`)
    const st = await statusUntil({ envfix: true, hdrfix: true })
    assert.ok(st.every((x) => x.connected), 'a round trip broke a server')
  })

  await check('59/1c: hfToken Replace sends the new token once (merged), Remove clears it; no answer carries it', async () => {
    let view = await invoke('settings:get')
    const replaced = await invoke('settings:set', { ...view, hfToken: HF_NEW })
    assert.deepEqual(leaks(replaced), [])
    assert.equal(replaced.hasHfToken, true)
    assert.equal(store.getSettings().hfToken, HF_NEW)
    assert.ok(!fileText().includes(HF_NEW) && !fileText().includes(HF_SEEDED), 'tokens must be encrypted on disk')
    assert.equal(JSON.parse(fileText()).settings.hfToken.__purrSecret, 1)
    await store.loadState()
    assert.equal(store.getSettings().hfToken, HF_NEW, 'the stored token decrypts on reload')
    view = await invoke('settings:get')
    const removed = await invoke('settings:set', { ...view, clearHfToken: true })
    assert.equal(removed.hasHfToken, undefined)
    assert.equal(store.getSettings().hfToken, '')
    assert.ok(!fileText().includes(HF_NEW), 'the removed token is still in the file')
    // put the seeded one back for the rest of the run
    view = await invoke('settings:get')
    await invoke('settings:set', { ...view, hfToken: HF_SEEDED })
    assert.equal(store.getSettings().hfToken, HF_SEEDED)
  })

  await check('59/1c: MCP env Replace merges one name and restarts the session with it; Remove clears only that name', async () => {
    let view = await invoke('settings:get')
    const withNew = (patch) => ({ ...view, mcpServers: view.mcpServers.map((c) => (c.id === 'mcp-row59-env' ? { ...c, ...patch } : c)) })
    const replaced = await invoke('settings:set', withNew({ env: { FIX_TOKEN: ENV_NEW } }))
    assert.deepEqual(leaks(replaced), [])
    assert.deepEqual(store.getSettings().mcpServers[0].env, { FIX_TOKEN: ENV_NEW, PLAIN: PLAIN_SEEDED })
    // the fake wants the seeded value's hash: the restarted session (with the
    // new value) is refused, which proves the replace took effect at once
    let st = await statusUntil({ envfix: false })
    assert.equal(st.find((s) => s.name === 'envfix')?.connected, false, 'the session kept the old value')
    view = await invoke('settings:get')
    await invoke('settings:set', withNew({ env: { FIX_TOKEN: ENV_SEEDED } }))
    st = await statusUntil({ envfix: true })
    assert.equal(st.find((s) => s.name === 'envfix')?.connected, true)
    view = await invoke('settings:get')
    const removed = await invoke('settings:set', withNew({ clearEnv: ['PLAIN'] }))
    assert.deepEqual(removed.mcpServers.find((c) => c.id === 'mcp-row59-env').envSet, [{ name: 'FIX_TOKEN', set: true }])
    assert.deepEqual(store.getSettings().mcpServers[0].env, { FIX_TOKEN: ENV_SEEDED })
    assert.ok(!fileText().includes(PLAIN_SEEDED) && !fileText().includes(ENV_NEW), 'a removed or replaced value is still in the file')
  })

  await check('59/1c: MCP header Remove makes the http fake refuse; Add puts it back (write-only)', async () => {
    let view = await invoke('settings:get')
    const patchHdr = (patch) => ({ ...view, mcpServers: view.mcpServers.map((c) => (c.id === 'mcp-row59-hdr' ? { ...c, ...patch } : c)) })
    const removed = await invoke('settings:set', patchHdr({ clearHeaders: ['X-Fix-Token'] }))
    assert.equal(removed.mcpServers.find((c) => c.id === 'mcp-row59-hdr').headersSet, undefined)
    assert.deepEqual(store.getSettings().mcpServers[1].headers, {})
    let st = await statusUntil({ hdrfix: false })
    assert.equal(st.find((s) => s.name === 'hdrfix')?.connected, false)
    view = await invoke('settings:get')
    const added = await invoke('settings:set', patchHdr({ headers: { 'X-Fix-Token': HDR_SEEDED } }))
    assert.deepEqual(leaks(added), [])
    st = await statusUntil({ hdrfix: true })
    assert.equal(st.find((s) => s.name === 'hdrfix')?.connected, true)
  })

  /* ======================================================= 59/1d target rule */

  await check('59/1d: stored MCP values follow the id and the target only (rename / path keep; command, args, transport, origin, id drop)', () => {
    const stored = [
      { id: 'mcp-a', name: 'a', transport: 'stdio', command: 'node', args: ['s.js'], env: { K: 'V-A' }, url: '', headers: {}, enabled: true, trusted: false, enabledTools: [] },
      { id: 'mcp-h', name: 'h', transport: 'http', command: '', args: [], env: {}, url: 'http://192.0.2.5:9000/mcp', headers: { H: 'V-H' }, enabled: true, trusted: false, enabledTools: [] },
    ]
    const red = settingsShared.redactSettings({ ...settingsShared.DEFAULT_SETTINGS, hfToken: 'T', mcpServers: stored })
    const m = (list) => settingsShared.mergeMcpSecrets(list, stored)
    const a = red.mcpServers[0]
    const h = red.mcpServers[1]
    assert.deepEqual(m([{ ...a, name: 'renamed' }])[0].env, { K: 'V-A' }, 'a rename keeps')
    assert.deepEqual(m([{ ...a, command: 'python' }])[0].env, {}, 'another command drops')
    assert.deepEqual(m([{ ...a, args: ['other.js'] }])[0].env, {}, 'other args drop')
    assert.deepEqual(m([{ ...a, command: 'python', env: { K: 'typed' } }])[0].env, { K: 'typed' }, 'a value typed for the new target is kept')
    assert.deepEqual(m([{ ...a, transport: 'http', url: 'http://192.0.2.5:9000/mcp' }])[0].headers, {}, 'another transport drops')
    assert.deepEqual(m([{ ...h, url: 'http://192.0.2.5:9000/other' }])[0].headers, { H: 'V-H' }, 'a path change keeps')
    assert.deepEqual(m([{ ...h, url: 'http://evil.example:9000/mcp' }])[0].headers, {}, 'another host drops')
    assert.deepEqual(m([{ ...h, url: 'http://192.0.2.5:9001/mcp' }])[0].headers, {}, 'another port drops')
    assert.deepEqual(m([{ ...a, id: 'mcp-b' }])[0].env, {}, 'another id never inherits')
    const merged = m([{ ...a, clearEnv: ['K'] }])[0]
    assert.deepEqual(merged.env, {})
    assert.ok(!('envSet' in merged) && !('clearEnv' in merged))
    // the whole-settings merge: '' keeps the stored token, clearHfToken drops it
    const base = settingsShared.normalizeSettings({ hfToken: 'T', mcpServers: stored })
    assert.equal(settingsShared.mergeSettingsSecrets({ ...red }, base).hfToken, 'T')
    assert.equal(settingsShared.mergeSettingsSecrets({ ...red, clearHfToken: true }, base).hfToken, '')
    assert.equal(settingsShared.mergeSettingsSecrets({ ...red, hfToken: 'N' }, base).hfToken, 'N')
    assert.ok(!JSON.stringify(red).includes('V-A') && !JSON.stringify(red).includes('V-H') && !JSON.stringify(red).includes('"T"'))
  })

  /* ======================================================= 59/1e renderer */

  await check('59/1e: the renderer never reads a value and shows set with Replace / Remove', () => {
    const sv = src('src/renderer/src/settingsView.ts')
    // row 83: the Hugging Face token row moved from the setup manager into
    // Settings > AI > Advanced (aiSection.ts)
    const su = src('src/renderer/src/aiSection.ts')
    assert.ok(!/\.hfToken\b/.test(su + sv + src('src/renderer/src/setupView.ts')), 'the renderer reads hfToken')
    assert.ok(!/\b(?:c|cfg)\.(?:env|headers)\b/.test(sv), 'the renderer reads MCP env / headers')
    assert.match(su, /Token set/)
    assert.match(su, /hf-token-replace/)
    assert.match(su, /hf-token-remove/)
    assert.match(su, /clearHfToken: true/)
    assert.ok(!/id="setupHfToken"[^>]*value="\$\{/.test(su), 'the token field is filled')
    assert.match(sv, /'mcp-secret-replace'/)
    assert.match(sv, /'mcp-secret-remove'/)
    assert.match(sv, /clearEnv: \[name\]/)
    assert.match(sv, /clearHeaders: \[name\]/)
    assert.match(sv, /state\.textContent = 'set'/)
    // the main-side consumers read main's own settings, never a renderer copy
    assert.match(src('src/main/domains/setup/internal/manager.ts'), /const settings = this\.deps\.getSettings\(\)\n\s*const headers = settings\.hfToken/)
    assert.match(src('src/main/domains/extensions/internal/extensionsIpc.ts'), /getStatus\(getSettings\(\)\.mcpServers/)
  })
} finally {
  await cleanup()
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('SECRETS_MAIN_ONLY_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_SECRETS_MAIN_ONLY_TESTS_PASSED')
process.exit(0)
