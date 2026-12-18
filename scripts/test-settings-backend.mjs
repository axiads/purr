#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 84 (settings-backend: login item and model search, main side only) unit
 * tests. Two halves, both with injected platform / loopback fakes:
 *
 *  Part 1, the login item: the settings key (openAtLogin, default off,
 *  normalize), the --hidden flag rule, the XDG autostart directory rule
 *  (XDG_CONFIG_HOME honoured, relative values ignored), the .desktop file
 *  content (Desktop Entry Exec quoting), and applyLoginItem per platform
 *  (darwin / win32 through the injected setLoginItemSettings, linux through a
 *  temporary autostart directory). Every filesystem check runs under a
 *  temporary HOME: the real ~/.config/autostart and ~/.config/purr are never
 *  touched.
 *
 *  Part 2, the model search: the fit verdict (evaluateFit, the recommend.ts
 *  budget rules) on fake hardware tables, the local rows (catalog + the
 *  Strata packs from the catalog's strata entries), the Hugging Face rows
 *  through a loopback fake of the documented endpoints (the search of
 *  huggingface_hub's list_models and the tree/main listing of the Hub's
 *  OpenAPI spec), the offline and timeout notes (local rows only), no
 *  credential ever sent, no redirect followed, and the host guard (only
 *  huggingface.co is reachable; the test origin only accepts 127.0.0.1).
 *  The IPC handler is called through an electron stub that records the
 *  handlers; the hardware is faked (PURR_TEST_FAKE_HW), so no GPU tool runs.
 *
 *  Part 3, 'Start <engine> when purr opens': the settings key and the boot
 *  decision (shared/engineBoot.ts).
 *
 * No real network, no real engines, no default engine port (every fake
 * listens on port 0), the owner's profile is never read. Zero dependencies.
 * Run: node scripts/test-settings-backend.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row84-'))
const fakeHome = join(tmpRoot, 'home')
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(fakeHome, { recursive: true })
mkdirSync(join(userDataDir, 'models'), { recursive: true })

// the electron stub records the IPC handlers (the row 60 pattern), so the
// real settings and setup handlers run against a temporary userData
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
globalThis.__row84Handlers = globalThis.__row84Handlers ?? new Map()
export const ipcMain = { handle: (c, f) => { globalThis.__row84Handlers.set(c, f) }, on: () => {} }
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
const invoke = async (ch, ...args) => {
  const h = globalThis.__row84Handlers.get(ch)
  if (!h) throw new Error(`no handler for ${ch}`)
  // an async wrapper: Electron turns a synchronous handler throw into a
  // rejected promise, the stub must behave the same
  return h({ sender: { id: 1 } }, ...args)
}

const settingsMod = await import('../src/shared/settings.ts')
const loginItem = await import('../src/main/lib/loginItem.ts')
const recommend = await import('../src/main/domains/setup/internal/recommend.ts')
const modelSearch = await import('../src/main/domains/setup/internal/modelSearch.ts')
const sourceOrigin = await import('../src/main/domains/setup/internal/sourceOrigin.ts')
const catalogMod = await import('../src/main/domains/setup/internal/catalog.ts')

/* ---------------- part 1: the login item setting ---------------- */

await check('settings: openAtLogin defaults to off and normalizes a boolean', () => {
  assert.equal(settingsMod.DEFAULT_SETTINGS.openAtLogin, false)
  assert.equal(settingsMod.normalizeSettings(null).openAtLogin, false)
  assert.equal(settingsMod.normalizeSettings({ openAtLogin: true }).openAtLogin, true)
  assert.equal(settingsMod.normalizeSettings({ openAtLogin: false }).openAtLogin, false)
  // a file from before the row, or a garbage value, falls to off
  assert.equal(settingsMod.normalizeSettings({ openAtLogin: 'yes' }).openAtLogin, false)
  assert.equal(settingsMod.normalizeSettings({ openAtLogin: 1 }).openAtLogin, false)
})

await check('--hidden: the flag rule (and macOS wasOpenedAtLogin)', () => {
  assert.equal(loginItem.shouldStartHidden(['--hidden']), true)
  // macOS: Electron 45 has no login args, the login launch is read from
  // getLoginItemSettings().wasOpenedAtLogin
  assert.equal(loginItem.shouldStartHidden(['/Applications/purr.app/Contents/MacOS/purr'], true), true)
  assert.equal(loginItem.shouldStartHidden(['/Applications/purr.app/Contents/MacOS/purr'], false), false)
  assert.equal(loginItem.shouldStartHidden(['/usr/bin/purr', '--hidden']), true)
  assert.equal(loginItem.shouldStartHidden([]), false)
  assert.equal(loginItem.shouldStartHidden(['--hiddenx']), false)
  assert.equal(loginItem.HIDDEN_START_FLAG, '--hidden')
})

await check('xdgAutostartDir: XDG_CONFIG_HOME honoured, relative ignored, home fallback', () => {
  assert.equal(loginItem.xdgAutostartDir({ XDG_CONFIG_HOME: join(tmpRoot, 'xdg') }, fakeHome), join(tmpRoot, 'xdg', 'autostart'))
  assert.equal(loginItem.xdgAutostartDir({}, fakeHome), join(fakeHome, '.config', 'autostart'))
  assert.equal(loginItem.xdgAutostartDir({ XDG_CONFIG_HOME: '' }, fakeHome), join(fakeHome, '.config', 'autostart'))
  // the XDG base directory rule: a relative value is invalid and ignored
  assert.equal(loginItem.xdgAutostartDir({ XDG_CONFIG_HOME: 'relative/path' }, fakeHome), join(fakeHome, '.config', 'autostart'))
})

await check('desktop file: Type, Name and the Exec line with the hidden flag', () => {
  const text = loginItem.renderAutostartDesktopFile('/opt/purr/purr')
  assert.match(text, /^\[Desktop Entry\]$/m)
  assert.match(text, /^Type=Application$/m)
  assert.match(text, /^Name=purr$/m)
  assert.match(text, /^Exec=\/opt\/purr\/purr --hidden$/m)
})

await check('desktop file: an Exec path with reserved characters is quoted and escaped', () => {
  // Desktop Entry Specification, the Exec key: space is reserved, the quote
  // encloses the argument, " ` $ \ get a backslash inside the quotes, then
  // the general string escape doubles every backslash, and % becomes %%
  assert.equal(loginItem.encodeExecArg('/opt/purr/purr'), '/opt/purr/purr')
  assert.equal(loginItem.encodeExecArg('/opt/my app/purr'), '"/opt/my app/purr"')
  // $ -> \$ (quote rule) -> \\$ (string rule): the spec's "\\$"
  assert.equal(loginItem.encodeExecArg('/opt/my app/p$urr'), '"/opt/my app/p\\\\$urr"')
  // a literal backslash ends as four backslashes (the spec's own example)
  assert.equal(loginItem.encodeExecArg('/opt/a\\b'), '"/opt/a\\\\\\\\b"')
  assert.equal(loginItem.encodeExecArg('/opt/100%/purr'), '/opt/100%%/purr')
  assert.throws(() => loginItem.encodeExecArg('/opt/a\nb'), /autostart/)
  const text = loginItem.renderAutostartDesktopFile('/home/u/Apps/purr 0.1.4.AppImage')
  assert.match(text, /^Exec="\/home\/u\/Apps\/purr 0\.1\.4\.AppImage" --hidden$/m)
})

await check('linux launch path: the AppImage file, not its temporary mount', () => {
  assert.equal(loginItem.linuxLaunchPath({ APPIMAGE: '/home/u/Apps/purr.AppImage' }, '/tmp/.mount_purrX/purr'), '/home/u/Apps/purr.AppImage')
  assert.equal(loginItem.linuxLaunchPath({}, '/opt/purr/purr'), '/opt/purr/purr')
  assert.equal(loginItem.linuxLaunchPath({ APPIMAGE: 'relative' }, '/opt/purr/purr'), '/opt/purr/purr')
})

await check('login item on darwin: setLoginItemSettings with openAtLogin only', () => {
  const calls = []
  const deps = {
    platform: 'darwin',
    launchPath: '/Applications/purr.app/Contents/MacOS/purr',
    autostartDir: join(tmpRoot, 'unused'),
    setLoginItemSettings: (s) => calls.push(s),
  }
  assert.deepEqual(loginItem.applyLoginItem(true, deps), { applied: true })
  assert.deepEqual(calls, [{ openAtLogin: true }])
  loginItem.applyLoginItem(false, deps)
  assert.deepEqual(calls[1], { openAtLogin: false })
  // Electron 45 has no args on darwin (the typings mark them @platform win32)
  assert.equal(calls[0].args, undefined)
})

await check('login item on win32: openAtLogin plus the --hidden args', () => {
  const calls = []
  const deps = {
    platform: 'win32',
    launchPath: 'C:\\purr\\purr.exe',
    autostartDir: join(tmpRoot, 'unused'),
    setLoginItemSettings: (s) => calls.push(s),
  }
  loginItem.applyLoginItem(true, deps)
  assert.deepEqual(calls[0], { openAtLogin: true, path: 'C:\\purr\\purr.exe', args: ['--hidden'] })
  loginItem.applyLoginItem(false, deps)
  assert.deepEqual(calls[1], { openAtLogin: false, path: 'C:\\purr\\purr.exe', args: ['--hidden'] })
  // a throwing OS call is reported, never thrown
  const r = loginItem.applyLoginItem(true, { ...deps, setLoginItemSettings: () => { throw new Error('denied') } })
  assert.deepEqual(r, { applied: false, reason: 'denied' })
})

await check('login item on linux: the autostart file in the injected directory', () => {
  const autostartDir = join(tmpRoot, 'autostart')
  const deps = {
    platform: 'linux',
    launchPath: '/opt/purr/purr',
    autostartDir,
    setLoginItemSettings: () => { throw new Error('linux must not call setLoginItemSettings') },
  }
  // the directory did not exist: enabling creates it and writes the file
  assert.equal(loginItem.applyLoginItem(true, deps).applied, true)
  const file = join(autostartDir, loginItem.AUTOSTART_FILE_NAME)
  assert.equal(existsSync(file), true)
  const text = readFileSync(file, 'utf8')
  assert.match(text, /^Type=Application$/m)
  assert.match(text, /^Exec=\/opt\/purr\/purr --hidden$/m)
  // the file lives in the temporary directory, never in the real home
  assert.ok(file.startsWith(tmpRoot), `autostart file outside the temp root: ${file}`)
  assert.equal(existsSync(join(fakeHome, '.config', 'autostart', loginItem.AUTOSTART_FILE_NAME)), false)
  // disabling removes purr's own file
  assert.equal(loginItem.applyLoginItem(false, deps).applied, true)
  assert.equal(existsSync(file), false)
  // disabling with no file is still applied
  assert.equal(loginItem.applyLoginItem(false, deps).applied, true)
  // a write failure is reported, never thrown (a path under a regular file:
  // mkdir fails with ENOTDIR, deterministically)
  const blocker = join(tmpRoot, 'not-a-directory')
  writeFileSync(blocker, 'x')
  const broken = { ...deps, autostartDir: join(blocker, 'autostart') }
  const r = loginItem.applyLoginItem(true, broken)
  assert.equal(r.applied, false)
  assert.ok(typeof r.reason === 'string' && r.reason.length > 0)
})

await check('login item on an unsupported platform: not applied, with a reason', () => {
  const r = loginItem.applyLoginItem(true, {
    platform: 'freebsd',
    launchPath: '/usr/local/bin/purr',
    autostartDir: join(tmpRoot, 'unused'),
    setLoginItemSettings: () => { throw new Error('must not be called') },
  })
  assert.equal(r.applied, false)
  assert.match(r.reason ?? '', /freebsd/)
})

/* ---------------- part 2: the fit rules on fake hardware ---------------- */

const hwGpu = {
  platform: 'linux', arch: 'x64', cpuModel: 'Test CPU', cpuCores: 8, totalRamMiB: 32768,
  gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060', vramMiB: 12288, computeCap: '8.6', driver: '550.54.14' }],
  modelsDir: join(userDataDir, 'models'), freeDiskMiB: 100000, notes: [],
}
const hwCpu = {
  platform: 'linux', arch: 'x64', cpuModel: 'Test CPU', cpuCores: 8, totalRamMiB: 16384,
  gpus: [], modelsDir: join(userDataDir, 'models'), freeDiskMiB: 100000, notes: [],
}
const hwMac = {
  platform: 'darwin', arch: 'arm64', cpuModel: 'Apple M3', cpuCores: 10, totalRamMiB: 36864, unifiedMiB: 36864,
  gpus: [{ vendor: 'apple', name: 'Apple M3', vramMiB: 0 }], modelsDir: join(userDataDir, 'models'), freeDiskMiB: 100000, notes: [],
}
const catalog = catalogMod.loadCatalog()
const byId = (id) => catalog.find((m) => m.id === id)

await check('evaluateFit: a GPU machine fits the small models, refuses the large packs', () => {
  const small = recommend.evaluateFit(byId('ollama-qwen2.5-7b'), hwGpu)
  assert.equal(small.fits, 'fits')
  assert.equal(small.needsMiB, 5491)
  assert.match(small.reason, /Fits in 12 GiB VRAM/)
  const large = recommend.evaluateFit(byId('strata-inkling-2-mini-sq-20'), hwGpu)
  assert.equal(large.fits, 'too-large')
  assert.match(large.reason, /^Too large:/)
})

await check('evaluateFit: a CPU-only machine measures against 60% of the RAM', () => {
  const small = recommend.evaluateFit(byId('ollama-llama3.2-1b'), hwCpu)
  assert.equal(small.fits, 'fits')
  assert.equal(small.needsMiB, 2284)
  assert.match(small.reason, /RAM/)
  const large = recommend.evaluateFit(byId('strata-hy4-flash-sq-96'), hwCpu)
  assert.equal(large.fits, 'too-large')
})

await check('evaluateFit: the Strata qwen36 pack does not run on a Mac (the runsOn rule)', () => {
  // the same budget would hold it (32768 <= 45875 unified); Strata's own
  // rule keeps it off the Mac engine, so the row is not a fit
  const qwen36 = recommend.evaluateFit(byId('strata-qwen3.6-35b-a3b-ud-q4-k-xl'), hwMac)
  assert.equal(qwen36.fits, 'too-large')
  assert.equal(qwen36.runs, false)
  assert.match(qwen36.reason, /does not run/)
  assert.equal(recommend.evaluateFit(byId('strata-inkling-2-mini-sq-10'), hwMac).runs, true)
})

await check('GGUF headroom: the same rule the catalog llama.cpp entries carry', () => {
  const entries = catalog.filter((m) => m.engine === 'llamacpp' && m.source.kind === 'hf')
  assert.ok(entries.length >= 3)
  for (const m of entries) {
    const expected = Math.ceil(m.sizeBytes / (1024 * 1024)) + modelSearch.GGUF_HEADROOM_MIB
    assert.ok(Math.abs(m.minRamMiB - expected) <= 1, `${m.id}: ${m.minRamMiB} vs ${expected}`)
    assert.equal(m.minVramMiB, m.minRamMiB, m.id)
  }
})

/* ---------------- part 2b: the search, local rows ---------------- */

await check('search: an empty query returns the local rows, no note, no network', async () => {
  // no test origin is set for this call: if the code reached the network the
  // fetch would go to the real huggingface.co and the check would fail on
  // timing; instead the assertion is that the local rows come back whole
  const r = await modelSearch.searchModels({ query: '', hardware: hwGpu })
  assert.equal(r.note, undefined)
  assert.ok(r.rows.length >= 20, `expected the catalog rows, got ${r.rows.length}`)
  assert.ok(r.rows.some((row) => row.id === 'ollama-qwen2.5-7b'))
  // the Strata model list is the catalog's strata entries
  assert.ok(r.rows.some((row) => row.id === 'strata-inkling-2-mini-sq-10'))
  assert.ok(r.rows.filter((row) => row.engine === 'strata').length >= 5)
  for (const row of r.rows) {
    assert.ok(['fits', 'too-large', 'unknown'].includes(row.fits), row.id)
    assert.equal(typeof row.sizeBytes, 'number')
    assert.ok(typeof row.reason === 'string' && row.reason.length > 0, row.id)
    assert.equal(typeof row.downloadable, 'boolean')
    assert.ok(['ollama', 'llamacpp', 'strata', 'basalt', 'vllm'].includes(row.engine))
  }
})

await check('search rows: an engine this machine does not support is not downloadable', async () => {
  const r = await modelSearch.searchModels({ query: '', hardware: hwCpu })
  const basalt = r.rows.find((row) => row.engine === 'basalt')
  const strata = r.rows.find((row) => row.engine === 'strata')
  assert.equal(basalt.downloadable, false)
  assert.match(basalt.reason, /Basalt needs/)
  assert.equal(strata.downloadable, false)
  const ollama = r.rows.find((row) => row.engine === 'ollama')
  assert.equal(ollama.downloadable, true)
  // a pack the engine does not run here is not downloadable either
  const mac = await modelSearch.searchModels({ query: 'qwen3.6', hardware: hwMac })
  const q36 = mac.rows.find((row) => row.id === 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  assert.equal(q36.downloadable, false)
})

/* ---------------- part 2c: the search, Hugging Face through a loopback fake ---------------- */

// the fake answers with the documented shapes: the search (list_models) ->
// [{ id }]; tree/main (the Hub OpenAPI "List folder content") -> [{ type,
// oid, size, path, lfs: { oid, size, pointerSize } }]. Every request's
// credential headers are recorded: none may ever arrive.
const shaA = 'a'.repeat(64)
const shaB = 'b'.repeat(64)
const QWEN_REPO = 'purr-test/Qwen2.5-3B-GGUF'
const Q4_BYTES = 1929903264
const Q8_BYTES = 3265617920
const Q5_BYTES = 2500000000
const seenUrls = []
const seenCredentials = []
const servers = []
function startServer(handler) {
  const srv = createServer(handler)
  servers.push(srv)
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ origin: `http://127.0.0.1:${srv.address().port}`, srv })))
}
const lfsFile = (path, size, oid) => ({ type: 'file', oid: `blob-${path}`, size, path, lfs: { oid, size, pointerSize: 135 } })
const hfFake = await startServer((req, res) => {
  seenUrls.push(req.url ?? '')
  for (const h of ['authorization', 'cookie', 'proxy-authorization']) if (req.headers[h] !== undefined) seenCredentials.push(`${h}: ${req.headers[h]}`)
  const url = new URL(req.url ?? '', 'http://127.0.0.1')
  if (url.pathname === '/api/models') {
    const search = (url.searchParams.get('search') ?? '').toLowerCase()
    // 'qwenfail' / 'qwenmove' are checked first: they also contain 'qwen'
    const repos = search.includes('qwenfail') ? [{ id: 'purr-test/Other-Repo' }]
      : search.includes('qwenmove') ? [{ id: 'purr-test/Moved-Repo' }]
      : search.includes('qwenbig') ? [{ id: 'purr-test/Big-Repo' }]
      : search.includes('qwen') ? [{ id: QWEN_REPO }, { id: '../../etc' }, { id: 42 }] : []
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(repos))
    return
  }
  const tree = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/main$/.exec(url.pathname)
  if (tree) {
    if (tree[1] === 'purr-test/Other-Repo') {
      res.writeHead(500).end()
      return
    }
    if (tree[1] === 'purr-test/Moved-Repo') {
      // a redirect, even to the same origin, is never followed
      res.writeHead(302, { location: `/api/models/${QWEN_REPO}/tree/main` }).end()
      return
    }
    if (tree[1] === 'purr-test/Big-Repo') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('[' + ' '.repeat(modelSearch.HF_MAX_BODY_BYTES) + ']')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify([
      lfsFile('Qwen2.5-3B-Instruct-Q4_K_M.gguf', Q4_BYTES, shaA),
      lfsFile('Qwen2.5-3B-Instruct-Q8_0.gguf', Q8_BYTES, shaB),
      // a GGUF file without published LFS metadata: not downloadable
      { type: 'file', oid: 'q5', size: Q5_BYTES, path: 'Qwen2.5-3B-Instruct-Q5_K_M.gguf' },
      // one part of a split model and a projector: never rows
      lfsFile('Qwen2.5-3B-Instruct-F16-00001-of-00002.gguf', 4e9, shaA),
      lfsFile('mmproj-Qwen2.5-3B-f16.gguf', 6e8, shaB),
      { type: 'directory', oid: 'd', size: 0, path: 'extra' },
      { type: 'file', oid: 'r', size: 120, path: 'README.md' },
    ]))
    return
  }
  res.writeHead(404).end()
})
process.env.PURR_SETUP_TEST_ORIGIN = hfFake.origin

await check('search: the Hub query carries the documented search and filter=gguf', async () => {
  seenUrls.length = 0
  const r = await modelSearch.searchModels({ query: 'qwen', hardware: hwGpu })
  const searchUrl = seenUrls.find((u) => u.startsWith('/api/models?'))
  assert.ok(searchUrl, `no search request reached the fake: ${seenUrls.join(', ')}`)
  const q = new URL(searchUrl, 'http://x').searchParams
  assert.equal(q.get('search'), 'qwen')
  assert.equal(q.get('filter'), 'gguf')
  assert.equal(r.note, undefined)
})

await check('search: GGUF rows carry the documented fields and the budget fit', async () => {
  const r = await modelSearch.searchModels({ query: 'qwen', hardware: hwGpu })
  const byFile = (f) => r.rows.find((row) => row.id === `hf:${QWEN_REPO}/${f}`)
  const q4 = byFile('Qwen2.5-3B-Instruct-Q4_K_M.gguf')
  const q8 = byFile('Qwen2.5-3B-Instruct-Q8_0.gguf')
  const q5 = byFile('Qwen2.5-3B-Instruct-Q5_K_M.gguf')
  assert.ok(q4 && q8 && q5, 'the GGUF rows are missing')
  // the fit is the recommend.ts budget rule: weights + the documented
  // headroom constant, measured against the GPU budget
  const mib = (bytes) => Math.ceil(bytes / (1024 * 1024)) + modelSearch.GGUF_HEADROOM_MIB
  assert.equal(q4.fits, 'fits')
  assert.equal(q4.needsMiB, mib(Q4_BYTES))
  assert.equal(q4.sizeBytes, Q4_BYTES)
  assert.equal(q4.engine, 'llamacpp')
  assert.deepEqual(q4.source, { kind: 'hf', repo: QWEN_REPO, file: 'Qwen2.5-3B-Instruct-Q4_K_M.gguf', sha256: shaA })
  assert.equal(q4.downloadable, true)
  assert.match(q4.reason, /Fits in/)
  assert.equal(q8.fits, 'fits')
  assert.equal(q8.needsMiB, mib(Q8_BYTES))
  // the file without a published SHA-256 stays in the list but is not
  // downloadable (catalog rule: no published hash, no download)
  assert.equal(q5.downloadable, false)
  assert.match(q5.reason, /published SHA-256/)
  // a non-GGUF file, a shard and a projector never become rows
  assert.equal(byFile('README.md'), undefined)
  assert.equal(byFile('Qwen2.5-3B-Instruct-F16-00001-of-00002.gguf'), undefined)
  assert.equal(byFile('mmproj-Qwen2.5-3B-f16.gguf'), undefined)
  assert.equal(r.rows.filter((row) => row.id.startsWith('hf:')).length, 3)
  // the bad repo ids of the search answer were never asked for
  assert.ok(!seenUrls.some((u) => u.includes('etc') || u.includes('/42/')), seenUrls.join(', '))
  // the query also matched the local catalog (the search merges both sources)
  assert.ok(r.rows.some((row) => row.id.startsWith('ollama-') || row.id.startsWith('llamacpp-') || row.id.startsWith('strata-')))
})

await check('search: a repository whose file list fails is reported, the rest stands', async () => {
  const r = await modelSearch.searchModels({ query: 'qwenfail', hardware: hwGpu })
  assert.equal(r.note, modelSearch.ALL_REPOS_FAILED_NOTE)
  assert.equal(r.rows.filter((row) => row.id.startsWith('hf:')).length, 0)
})

await check('search: a redirect is never followed, an oversized answer is refused', async () => {
  seenUrls.length = 0
  const moved = await modelSearch.searchModels({ query: 'qwenmove', hardware: hwGpu })
  assert.equal(moved.note, modelSearch.ALL_REPOS_FAILED_NOTE)
  assert.ok(!seenUrls.includes(`/api/models/${QWEN_REPO}/tree/main`), 'the redirect was followed')
  const big = await modelSearch.searchModels({ query: 'qwenbig', hardware: hwGpu })
  assert.equal(big.note, modelSearch.ALL_REPOS_FAILED_NOTE)
})

await check('search: offline answers the local rows with a note', async () => {
  // a port nothing listens on: the connection fails, the local rows stand
  const dead = await startServer(() => {})
  dead.srv.close()
  const saved = process.env.PURR_SETUP_TEST_ORIGIN
  process.env.PURR_SETUP_TEST_ORIGIN = dead.origin
  try {
    const r = await modelSearch.searchModels({ query: 'qwen', hardware: hwGpu, hfTimeoutMs: 2000 })
    assert.ok(r.note, 'a note must say the Hub did not answer')
    // the local rows that match the query stand
    assert.ok(r.rows.some((row) => row.id === 'ollama-qwen2.5-7b'))
    assert.equal(r.rows.filter((row) => row.id.startsWith('hf:')).length, 0)
  } finally {
    process.env.PURR_SETUP_TEST_ORIGIN = saved
  }
})

await check('search: a hanging Hub hits the timeout and answers the local rows with a note', async () => {
  const hanging = await startServer(() => { /* never answers */ })
  const saved = process.env.PURR_SETUP_TEST_ORIGIN
  process.env.PURR_SETUP_TEST_ORIGIN = hanging.origin
  try {
    const started = Date.now()
    const r = await modelSearch.searchModels({ query: 'qwen', hardware: hwGpu, hfTimeoutMs: 250 })
    const elapsed = Date.now() - started
    assert.ok(r.note, 'the timeout must produce a note')
    assert.ok(elapsed < 5000, `the timeout did not bound the search (${elapsed} ms)`)
  } finally {
    process.env.PURR_SETUP_TEST_ORIGIN = saved
  }
})

/* ---------------- part 2d: the host guard ---------------- */

await check('host guard: only the allowlisted Hub is fetchable, the test origin only 127.0.0.1', () => {
  assert.equal(sourceOrigin.isAllowedHost('huggingface.co'), true)
  assert.equal(sourceOrigin.isAllowedHost('us.aws.cdn.hf.co'), true)
  assert.equal(sourceOrigin.isAllowedHost('example.com'), false)
  // positive control: a non-allowlisted host is refused by the same guard
  // every search request passes through
  const saved = process.env.PURR_SETUP_TEST_ORIGIN
  delete process.env.PURR_SETUP_TEST_ORIGIN
  try {
    assert.throws(() => sourceOrigin.assertFetchable(new URL('https://example.com/api/models')), /allowlist/)
    assert.doesNotThrow(() => sourceOrigin.assertFetchable(new URL('https://huggingface.co/api/models')))
  } finally {
    if (saved !== undefined) process.env.PURR_SETUP_TEST_ORIGIN = saved
  }
  // with the test origin active, the override refuses everything else (the
  // guard the loopback fake tests run under)
  assert.throws(() => sourceOrigin.assertFetchable(new URL('https://huggingface.co/api/models')), /PURR_SETUP_TEST_ORIGIN/)
  assert.equal(sourceOrigin.testOriginFromEnv('http://127.0.0.1:8123'), 'http://127.0.0.1:8123')
  assert.equal(sourceOrigin.testOriginFromEnv('http://example.com:81'), null)
  assert.equal(sourceOrigin.testOriginFromEnv('ftp://127.0.0.1:81'), null)
})

/* ---------------- part 3: the IPC channels ---------------- */

// the handler probes this machine: the probe answers the fake table (honoured
// only with PURR_TEST_HIDDEN=1), so no nvidia-smi / rocm-smi runs
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_FAKE_HW = JSON.stringify(hwGpu)
const store = await import('../src/main/domains/memory/internal/store.ts')
const { regSettings } = await import('../src/main/domains/memory/internal/storeIpc.ts')
const { regSetup } = await import('../src/main/domains/setup/internal/ipc.ts')
await store.loadState()
regSettings()
regSetup()

await check('settings IPC: openAtLogin round-trips through settings:get / settings:set', async () => {
  const before = await invoke('settings:get')
  assert.equal(before.openAtLogin, false)
  const after = await invoke('settings:set', { ...before, openAtLogin: true })
  assert.equal(after.openAtLogin, true)
  const again = await invoke('settings:get')
  assert.equal(again.openAtLogin, true)
  // the persisted file (temporary userData) carries the switch
  const file = JSON.parse(readFileSync(join(userDataDir, 'purr-data.json'), 'utf8'))
  assert.equal(file.settings.openAtLogin, true)
  // and a garbage value still falls to off through the IPC boundary
  await invoke('settings:set', { ...again, openAtLogin: 'yes' })
  assert.equal((await invoke('settings:get')).openAtLogin, false)
})

await check('setup:model-search: a valid query answers the rows through the handler', async () => {
  seenUrls.length = 0
  const r = await invoke('setup:model-search', { query: 'zzz-no-such-model-84' })
  assert.ok(Array.isArray(r.rows))
  assert.equal(r.rows.length, 0)
  assert.equal(r.note, undefined)
  // the handler went through the guard: the fake saw the search request
  assert.ok(seenUrls.some((u) => u.startsWith('/api/models?')), seenUrls.join(', '))
})

await check('setup:model-search: a wrong payload is refused in main', async () => {
  await assert.rejects(() => invoke('setup:model-search', 'nope'), /Invalid setup payload/)
  await assert.rejects(() => invoke('setup:model-search', { query: 42 }), /Invalid setup payload/)
  await assert.rejects(() => invoke('setup:model-search', null), /Invalid setup payload/)
  await assert.rejects(() => invoke('setup:model-search', []), /Invalid setup payload/)
})

await check('setup:model-search: the query is capped, a long one still answers', async () => {
  seenUrls.length = 0
  const r = await invoke('setup:model-search', { query: 'a'.repeat(5000) })
  assert.ok(Array.isArray(r.rows))
  const sent = new URL(seenUrls.find((u) => u.startsWith('/api/models?')), 'http://x').searchParams.get('search')
  assert.equal(sent.length, 200)
})

await check('setup:model-search: nothing private leaves: the stored HF token is never sent', async () => {
  const cur = await invoke('settings:get')
  await invoke('settings:set', { ...cur, hfToken: 'hf_row84_secret_token' })
  // positive control: main does hold the token the search must not send
  assert.equal(store.getSettings().hfToken, 'hf_row84_secret_token')
  seenUrls.length = 0
  seenCredentials.length = 0
  const r = await invoke('setup:model-search', { query: 'qwen' })
  assert.ok(r.rows.some((row) => row.id.startsWith('hf:')), 'the fake answered')
  assert.ok(seenUrls.length >= 2)
  // positive control: the recorder does see a header that is sent
  const probe = await fetch(`${hfFake.origin}/api/models?search=none`, { headers: { authorization: 'Bearer control' } })
  await probe.text()
  assert.deepEqual(seenCredentials, ['authorization: Bearer control'])
  assert.ok(!seenUrls.some((u) => u.includes('hf_row84_secret_token')))
  assert.ok(!JSON.stringify(r).includes('hf_row84_secret_token'))
})

/* ---------------- part 3b: 'Start <engine> when purr opens' ---------------- */

const engineBoot = await import('../src/shared/engineBoot.ts')

await check('engineStateApplies: a local engine\'s state shows only for its own connection or none selected (owner 2026-12-17)', () => {
  // the bug: Strata failed to start, the user picked Qwen 4 on another server, the pill still said 'Strata · Failed'
  assert.equal(engineBoot.engineStateApplies('manual:basalt-qwen4', 'strata'), false)
  assert.equal(engineBoot.engineStateApplies('purr:ollama', 'strata'), false)
  assert.equal(engineBoot.engineStateApplies('purr:strata', 'strata'), true)
  assert.equal(engineBoot.engineStateApplies(null, 'strata'), true)
  assert.equal(engineBoot.engineStateApplies(undefined, 'llamacpp'), true)
})

await check('the footer pill and the chat banner both go through engineStateApplies', () => {
  const pill = readFileSync(new URL('../src/renderer/src/domains/providers/internal/engineControl.ts', import.meta.url), 'utf8')
  const fn = pill.slice(pill.indexOf('export function ctlPill('), pill.indexOf('function ensureListening('))
  assert.match(fn, /engineStateApplies\(engine\.selectedProvider, id\)/)
  const chat = readFileSync(new URL('../src/renderer/src/domains/chat/internal/engineStates.ts', import.meta.url), 'utf8')
  const view = chat.slice(chat.indexOf('export function chatEngineView('), chat.indexOf('function logo('))
  assert.match(view, /engineStateApplies\(engine\.selectedProvider, p\.engine\)/)
})

await check('engineStartOnOpen: default on, known engines and booleans only', () => {
  assert.deepEqual(settingsMod.DEFAULT_SETTINGS.engineStartOnOpen, {})
  assert.deepEqual(settingsMod.normalizeSettings(null).engineStartOnOpen, {})
  assert.deepEqual(settingsMod.normalizeSettings({ engineStartOnOpen: { strata: false, ollama: true, nvidia: false, basalt: 'no' } }).engineStartOnOpen, { strata: false, ollama: true })
  assert.deepEqual(settingsMod.normalizeSettings({ engineStartOnOpen: [false] }).engineStartOnOpen, {})
  assert.equal(engineBoot.engineStartsOnOpen({}, 'strata'), true)
  assert.equal(engineBoot.engineStartsOnOpen(undefined, 'strata'), true)
  assert.equal(engineBoot.engineStartsOnOpen({ strata: false }, 'strata'), false)
  assert.equal(engineBoot.engineStartsOnOpen({ strata: false }, 'llamacpp'), true)
})

await check('boot decision: the switch off leaves the managed engine stopped, never the wizard', () => {
  const strata = {
    probeOnline: false, onlineProviderIds: [], endpoints: [{ id: 'purr:strata', label: 'purr Strata' }],
    managedEngine: { engine: 'strata', modelId: 'strata-inkling-2-mini-sq-10' }, setupCompleted: true, setupDismissed: false,
  }
  // default (absent) and explicit on: the row 69 autostart
  assert.equal(engineBoot.bootDecision(strata).kind, 'autostart')
  assert.equal(engineBoot.bootDecision({ ...strata, managedStartOnOpen: true }).kind, 'autostart')
  // off: nothing starts, the engine's own connection is not an offline remote
  assert.deepEqual(engineBoot.bootDecision({ ...strata, managedStartOnOpen: false }), { kind: 'none' })
  // off, with another saved connection offline: that one is retried
  const both = { ...strata, endpoints: [...strata.endpoints, { id: 'manual:1', label: 'Office server' }], managedStartOnOpen: false }
  assert.deepEqual(engineBoot.bootDecision(both), { kind: 'remote-offline', name: 'Office server' })
  // off, something else online: nothing to do
  assert.deepEqual(engineBoot.bootDecision({ ...strata, managedStartOnOpen: false, probeOnline: true, onlineProviderIds: ['auto-ollama'] }), { kind: 'none' })
})

await check('boot decision: the renderer passes the per-engine switch (source check)', () => {
  const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
  const src = readFileSync(join(repoRoot, 'src/renderer/src/domains/providers/internal/engineControl.ts'), 'utf8')
  assert.match(src, /managedStartOnOpen:[^\n]*engineStartsOnOpen\(settings\.engineStartOnOpen, m\.engine\)/)
})

await check('main: the login launch creates no window; only the packaged app outside test mode registers (source check)', () => {
  const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
  const src = readFileSync(join(repoRoot, 'src/main/index.ts'), 'utf8')
  assert.match(src, /if \(!startHidden\) createWindow\(\)/)
  assert.match(src, /getLoginItemSettings\(\)\.wasOpenedAtLogin/)
  assert.match(src, /if \(app\.isPackaged && !hiddenTestMode\) \{\s*const loginItemDeps/)
  assert.match(src, /linuxLaunchPath\(process\.env, process\.execPath\)/)
})

/* ---------------- part 4: the row's own standing rules ---------------- */

await check('no em or en dash in the row files', () => {
  // positive control: the pattern finds a violation written here first
  assert.match('a\u2014b\u2013c', /[\u2013\u2014]/)
  const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
  const files = [
    'src/shared/settings.ts',
    'src/main/lib/loginItem.ts',
    'src/shared/contracts/setup.ts',
    'src/shared/contracts/types.ts',
    'src/main/domains/setup/internal/recommend.ts',
    'src/main/domains/setup/internal/modelSearch.ts',
    'src/main/domains/setup/internal/ipc.ts',
    'src/preload/index.ts',
    'src/main/index.ts',
    'src/shared/engineBoot.ts',
    'src/renderer/src/domains/providers/internal/engineControl.ts',
    'scripts/test-settings-backend.mjs',
  ]
  const offenders = []
  for (const rel of files) {
    const m = /[\u2013\u2014]/.exec(readFileSync(join(repoRoot, rel), 'utf8'))
    if (m) offenders.push(`${rel}: ${m[0]}`)
  }
  assert.deepEqual(offenders, [], `em or en dash found: ${offenders.join('; ')}`)
})

await check('zero runtime dependencies: package.json has no dependencies field', () => {
  // positive control: a dependencies field is exactly what the check finds
  assert.notEqual(JSON.parse('{"dependencies":{"x":"1"}}').dependencies, undefined)
  const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies, undefined)
})

/* ---------------- cleanup and result ---------------- */

for (const { srv } of servers) {
  try {
    srv.closeAllConnections?.()
    srv.close()
  } catch { /* already closed */ }
}
rmSync(tmpRoot, { recursive: true, force: true })
delete process.env.PURR_SETUP_TEST_ORIGIN

console.log(`RESULT: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)