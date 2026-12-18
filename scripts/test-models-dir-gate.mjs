#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 60 (row 59 REPORT-B decision 8, owner follow-up of 2026-12-16): the
 * setup manager's models folder is gated on the write side. A custom
 * settings.modelsDir is used (download, sidecar, delete, listing, probe)
 * only once main approved it through the folder picker (row 59 approval
 * record); otherwise purr uses <userData>/models and says why.
 *
 *   60a  a pre-row-59 profile's custom models folder is approved by the
 *        row 59 migration and keeps working: setup:download writes there.
 *   60b  a models folder injected through settings:set (never picked) is
 *        not written: the download lands in the default folder, the task's
 *        done message and log say why; setup:remove does not delete there;
 *        setup:models does not list it; an `approvals` field smuggled into
 *        store:save does not approve it; the probe reports it.
 *   60c  a folder picked through the picker (approvePickedFolder, what
 *        fs:pick-folder calls) and then saved as modelsDir is written.
 *   60d  the pure resolver, the wiring and a mutation check (an always-true
 *        approval makes the injected folder writable, so 60b is real).
 *
 * Temporary directories only; the owner's profile (~/.config/purr) is never
 * read. The Hugging Face side is a loopback fake (PURR_SETUP_TEST_ORIGIN at
 * http://127.0.0.1:<ephemeral>); no real network, no default engine port.
 * The electron stub records the IPC handlers so the real handlers of
 * storeIpc and setup/ipc are called. Zero dependencies.
 * Run: node scripts/test-models-dir-gate.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row60-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })

const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
globalThis.__row60Handlers = globalThis.__row60Handlers ?? new Map()
export const ipcMain = { handle: (c, f) => { globalThis.__row60Handlers.set(c, f) }, on: () => {} }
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const servers = []
const root = fileURLToPath(new URL('..', import.meta.url))
const src = (p) => readFileSync(join(root, p), 'utf8')
const invoke = (ch, ...args) => {
  const h = globalThis.__row60Handlers.get(ch)
  if (!h) throw new Error(`no handler for ${ch}`)
  return h({ sender: { id: 1 } }, ...args)
}
const sha = (b) => createHash('sha256').update(b).digest('hex')
const listFiles = (d) => (existsSync(d) ? readdirSync(d).sort() : [])

// the folders of the scenario
const mk = (name) => {
  const p = join(tmpRoot, name)
  mkdirSync(p, { recursive: true })
  return p
}
const migratedDir = mk('old-models')  // a pre-row-59 custom models folder
const injectedDir = mk('injected')    // what a compromised renderer sets
const pickedDir = mk('picked-models') // what the folder dialog returns
const defaultDir = join(userDataDir, 'models')
// a file already sitting in the injected folder: delete / list must not touch it
writeFileSync(join(injectedDir, 'victim.gguf'), 'not purr\'s')

// loopback Hugging Face fake: tree API (sha) + resolve, any file name
const bytesOf = (file) => Buffer.from(`row60-bytes-${file}`)
const hfFake = await new Promise((resolve) => {
  const seen = []
  const srv = createServer((req, res) => {
    seen.push(req.url)
    let m = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/main$/.exec(req.url ?? '')
    if (m) {
      const files = ['a.gguf', 'b.gguf', 'c.gguf', 'd.gguf', 'e.gguf']
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(files.map((f) => ({ type: 'file', path: f, size: bytesOf(f).length, lfs: { oid: sha(bytesOf(f)), size: bytesOf(f).length } }))))
      return
    }
    m = /^\/([^/]+\/[^/]+)\/resolve\/main\/([^/]+)$/.exec(req.url ?? '')
    if (m) {
      const b = bytesOf(m[2])
      res.writeHead(200, { 'content-length': String(b.length) })
      res.end(b)
      return
    }
    res.writeHead(404).end()
  })
  servers.push(srv)
  srv.listen(0, '127.0.0.1', () => resolve({ origin: `http://127.0.0.1:${srv.address().port}`, seen }))
})
process.env.PURR_SETUP_TEST_ORIGIN = hfFake.origin

// a profile written before row 59: no approvals, a custom models folder
writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
  version: 3, theme: 'dark', selectedModel: null, currentId: 's-1',
  sessions: [{ id: 's-1', title: 'old', files: [], messages: [], workFolder: null, created: 1 }],
  settings: { modelsDir: migratedDir },
}))

const store = await import('../src/main/domains/memory/internal/store.ts')
const { regSettings, regStore } = await import('../src/main/domains/memory/internal/storeIpc.ts')
const { regSetup, modelsDirState } = await import('../src/main/domains/setup/internal/ipc.ts')
const managerMod = await import('../src/main/domains/setup/internal/manager.ts')
const { resolveModelsDir, unapprovedModelsDirMessage } = await import('../src/main/domains/setup/internal/modelsDir.ts')
const { approvePickedFolder } = await import('../src/main/domains/documents/internal/approvalActions.ts')
const approvalsMod = await import('../src/main/domains/memory/internal/approvals.ts')

await store.loadState()
regSettings()
regStore()
regSetup()
const events = []
managerMod.getSetupManager().setProgressSink?.((p) => events.push(p))
if (!managerMod.getSetupManager().setProgressSink) throw new Error('setProgressSink missing')

async function setModelsDir(dir) {
  const s = await invoke('settings:get')
  await invoke('settings:set', { ...s, modelsDir: dir })
}
async function download(file) {
  const { taskId } = await invoke('setup:download', { custom: { kind: 'hf', repo: 'fx/row60', file, sha256: '' } })
  const t0 = Date.now()
  const end = () => events.find((e) => e.taskId === taskId && (e.phase === 'done' || e.phase === 'error'))
  while (Date.now() - t0 < 10000 && !end()) await sleep(25)
  const fin = end()
  assert.ok(fin, 'the download task did not finish')
  assert.equal(fin.phase, 'done', JSON.stringify(fin))
  return { fin, taskId, all: events.filter((e) => e.taskId === taskId) }
}
/** a probe through a manager wired like regSetup, hardware and ports stubbed */
async function probeWired() {
  const mgr = new managerMod.SetupManager({
    enginesDir: join(tmpRoot, 'engines'),
    modelsDir: () => modelsDirState().dir,
    modelsDirUnapproved: () => modelsDirState().unapproved,
    getSettings: store.getSettings,
    setSettings: (n) => store.setSettings(n),
    hardware: async () => ({ platform: 'linux', arch: 'x64', cpuModel: 'test', cpuCores: 1, totalRamMiB: 1024, gpus: [], modelsDir: modelsDirState().dir, freeDiskMiB: 1, notes: [] }),
    catalog: () => [],
    probePort: async () => null,
    probeStrataSignal: async () => false,
    portInUse: async () => false,
    homeDir: join(tmpRoot, 'home'),
    pathEnv: '',
  })
  try {
    return await mgr.probe()
  } finally {
    mgr.stopEnginesNow()
  }
}

try {
  /* ======================================================= 60a migration */

  await check('60a: the migration-approved custom folder (pre-row-59 profile) is used and written', async () => {
    const st = modelsDirState()
    assert.equal(st.dir, migratedDir)
    assert.equal(st.unapproved, null)
    const { fin } = await download('a.gguf')
    assert.deepEqual(readFileSync(join(migratedDir, 'a.gguf')), bytesOf('a.gguf'))
    assert.ok(existsSync(join(migratedDir, 'a.gguf.purr.json')), 'the sidecar is missing')
    assert.ok(!existsSync(join(defaultDir, 'a.gguf')), 'written to the default folder too')
    assert.ok(!/not chosen/.test(fin.message ?? ''), fin.message)
    assert.equal((await probeWired()).modelsDirUnapproved, undefined)
  })

  /* ======================================================= 60b injected */

  await check('60b: a modelsDir injected through settings:set is not written; the download goes to the default folder and says why', async () => {
    await setModelsDir(injectedDir)
    assert.equal(store.getSettings().modelsDir, injectedDir, 'the setting itself is kept (only its use is gated)')
    const st = modelsDirState()
    assert.equal(st.dir, defaultDir)
    assert.equal(st.unapproved, injectedDir)
    const { fin, taskId, all } = await download('b.gguf')
    assert.deepEqual(listFiles(injectedDir), ['victim.gguf'], 'the injected folder was written')
    assert.deepEqual(readFileSync(join(defaultDir, 'b.gguf')), bytesOf('b.gguf'))
    assert.ok(existsSync(join(defaultDir, 'b.gguf.purr.json')), 'the sidecar did not follow the default folder')
    assert.match(fin.message ?? '', /was not chosen in purr's folder picker/)
    assert.ok((fin.message ?? '').includes(injectedDir) && (fin.message ?? '').includes(defaultDir), fin.message)
    assert.ok(all.some((e) => e.phase === 'download' && /Use Choose folder/.test(e.message ?? '')), 'no progress notice')
    assert.ok(managerMod.getSetupManager().getTaskLogs(taskId).some((l) => /not chosen/.test(l)), 'no log line')
  })

  await check('60b: setup:remove and setup:models do not reach into the injected folder', async () => {
    assert.equal(await invoke('setup:remove', { modelId: 'hf:fx/row60/victim.gguf' }), false)
    assert.ok(existsSync(join(injectedDir, 'victim.gguf')), 'the injected folder lost a file')
    const listed = await invoke('setup:models')
    assert.ok(!listed.some((m) => /victim/.test(m.id)), 'the injected folder was listed')
    assert.ok(listed.some((m) => /b\.gguf/.test(m.id)), 'the default folder model is not listed')
  })

  await check('60b: an approvals field smuggled into store:save does not approve the folder', async () => {
    const st = await invoke('store:get')
    await invoke('store:save', { ...st, approvals: { roots: [injectedDir], files: [] }, migrations: [] })
    await store.pendingStoreWrites?.()
    assert.equal(modelsDirState().unapproved, injectedDir)
    const { fin } = await download('c.gguf')
    assert.deepEqual(listFiles(injectedDir), ['victim.gguf'])
    assert.ok(existsSync(join(defaultDir, 'c.gguf')))
    assert.match(fin.message ?? '', /not chosen/)
  })

  await check('60b: the probe reports the refused folder; hardware.modelsDir is the default', async () => {
    const p = await probeWired()
    assert.equal(p.modelsDirUnapproved, injectedDir)
    assert.equal(p.hardware.modelsDir, defaultDir)
  })

  /* ======================================================= 60c picked */

  await check('60c: a folder picked through the picker and saved as modelsDir is written', async () => {
    await approvePickedFolder(pickedDir)
    await setModelsDir(pickedDir)
    const st = modelsDirState()
    assert.equal(st.dir, pickedDir)
    assert.equal(st.unapproved, null)
    const { fin } = await download('d.gguf')
    assert.deepEqual(readFileSync(join(pickedDir, 'd.gguf')), bytesOf('d.gguf'))
    assert.ok(!/not chosen/.test(fin.message ?? ''), fin.message)
    assert.equal((await probeWired()).modelsDirUnapproved, undefined)
    await store.pendingStoreWrites?.()
    const file = JSON.parse(readFileSync(join(userDataDir, 'purr-data.json'), 'utf8'))
    assert.ok(file.approvals.roots.includes(pickedDir), 'the approval is not persisted')
    assert.deepEqual(listFiles(injectedDir), ['victim.gguf'])
  })

  /* ======================================================= 60d pure + wiring */

  await check('60d: resolveModelsDir table and message', async () => {
    const yes = () => true
    const no = () => false
    assert.deepEqual(resolveModelsDir(null, yes, '/d'), { dir: '/d', unapproved: null })
    assert.deepEqual(resolveModelsDir('', yes, '/d'), { dir: '/d', unapproved: null })
    assert.deepEqual(resolveModelsDir(42, yes, '/d'), { dir: '/d', unapproved: null })
    assert.deepEqual(resolveModelsDir('/c', yes, '/d'), { dir: '/c', unapproved: null })
    assert.deepEqual(resolveModelsDir('/c', no, '/d'), { dir: '/d', unapproved: '/c' })
    const msg = unapprovedModelsDirMessage('/c', '/d')
    assert.match(msg, /Use Choose folder to pick it\.$/)
    assert.ok(!/[\u2013\u2014]/.test(msg), 'dash character in the message')
  })

  await check('60d: wiring: regSetup uses the gated folder, fs:pick-folder approves, the UI offers Choose folder', async () => {
    const ipc = src('src/main/domains/setup/internal/ipc.ts')
    assert.match(ipc, /modelsDir: modelsDirOf,/)
    assert.match(ipc, /modelsDirUnapproved: \(\) => modelsDirState\(\)\.unapproved/)
    assert.match(ipc, /folderApproved\(p, getApprovals\(\)\)/)
    assert.ok(!/s\.modelsDir \?\?/.test(ipc), 'the ungated fallback is back')
    const mgr = src('src/main/domains/setup/internal/manager.ts')
    assert.ok(!/join\(this\.deps\.modelsDir\(\), `\$\{baseName\}\.purr\.json`\)/.test(mgr), 'the sidecar reads the folder twice')
    const main = src('src/main/index.ts')
    assert.match(main, /'fs:pick-folder'[\s\S]{0,700}approvePickedFolder\(picked\)/)
    // row 83: the models folder row lives in Settings > AI > Advanced
    const ui = src('src/renderer/src/aiSection.ts')
    assert.match(ui, /modelsDirUnapproved/)
    assert.match(ui, /'Choose folder'/)
    assert.match(ui, /setupModelsDirUnapproved/)
    assert.match(ui, /purr\.fs\.pickFolder\(\)[\s\S]{0,120}persist\(\{ modelsDir: dir \}/)
  })

  await check('60d: mutation: an always-true approval would write the injected folder (so 60b is a real check)', async () => {
    const broken = resolveModelsDir(injectedDir, () => true, defaultDir)
    assert.equal(broken.dir, injectedDir)
    const real = resolveModelsDir(injectedDir, (p) => approvalsMod.folderApproved(p, store.getApprovals()), defaultDir)
    assert.equal(real.dir, defaultDir)
    // and the manager really writes wherever modelsDir() points
    const mutEvents = []
    const mgr = new managerMod.SetupManager({
      enginesDir: join(tmpRoot, 'engines'),
      modelsDir: () => broken.dir,
      getSettings: store.getSettings,
      setSettings: (n) => store.setSettings(n),
      sendProgress: (p) => mutEvents.push(p),
      catalog: () => [],
      probePort: async () => null,
      testOrigin: hfFake.origin,
    })
    const { taskId } = mgr.download({ custom: { kind: 'hf', repo: 'fx/row60', file: 'e.gguf', sha256: '' } })
    const t0 = Date.now()
    while (Date.now() - t0 < 10000 && !mutEvents.some((e) => e.taskId === taskId && (e.phase === 'done' || e.phase === 'error'))) await sleep(25)
    mgr.stopEnginesNow()
    assert.ok(existsSync(join(injectedDir, 'e.gguf')), 'the mutant did not write: the 60b checks would prove nothing')
  })
} finally {
  for (const s of servers) { try { s.closeAllConnections?.(); s.close() } catch { /* n/a */ } }
  try { managerMod.resetSetupManager() } catch { /* n/a */ }
  try { await store.pendingStoreWrites?.() } catch { /* n/a */ }
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* n/a */ }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
