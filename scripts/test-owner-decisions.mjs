#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 57 (owner decisions of 2026-12-16 on the overnight report, section 4).
 * Regression tests of the code parts:
 *
 *   57/1   .purr/.gitignore keeps the local state ignored but lets
 *          instructions.md and skills/** be committed (git check-ignore in a
 *          fixture repo); purr's old content '*' is upgraded, a user-edited
 *          file is left alone; Stage all stages the committable files only.
 *   57/2   no demo sessions on a first run (source checks; the runtime suite
 *          checks the empty state and the example link in the real app).
 *   57/3   one label pair everywhere: 'Connect a cloud API', 'Set up a local
 *          model' (the old wordings are gone from src/).
 *   57/5a  the read gate: traversal, an absolute outside path and a symlink
 *          escape are refused; normal reads (picked file, persisted file,
 *          inside a work folder, the folder itself, a data area, a root
 *          reached through a symlink) still work; every renderer read
 *          channel consults it (fs:read-file, docs:parse, fs:stat,
 *          fs:list-folder, skills:import, agent:start's attached files).
 *   57/5b  API keys only in main: settings:get / settings:set / store:get /
 *          engine:probe carry hasKey and never the key (deep scan for the
 *          seeded key string); a new key is merged once, replace and remove
 *          work, a key never follows its connection to another host; a key
 *          stored before row 57 keeps working (probe and Test use it).
 *
 * Temporary directories and loopback fakes on ephemeral ports only; no real
 * network, no real key, the owner's profile (~/.config/purr) is never read.
 * The electron stub records the IPC handlers so the real handlers of
 * storeIpc / engineIpc / extensionsIpc are called. Zero dependencies.
 * Run: node scripts/test-owner-decisions.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row57-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })

// a key stored BEFORE row 57 (migration): the file main reads at first load
const SEEDED_KEY = 'purr-row57-seeded-key-7f3a91'
const NEW_KEY = 'purr-row57-new-key-c0ffee'

const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
globalThis.__row57Handlers = globalThis.__row57Handlers ?? new Map()
export const ipcMain = { handle: (c, f) => { globalThis.__row57Handlers.set(c, f) }, on: () => {} }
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

// test-only switches (honoured only with PURR_TEST_HIDDEN=1): no auto probe
// of the default engine ports, so nothing but the fakes below is contacted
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
const servers = []
process.on('exit', () => {
  for (const s of servers) { try { s.closeAllConnections?.(); s.close() } catch { /* n/a */ } }
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* n/a */ }
})
const root = fileURLToPath(new URL('..', import.meta.url))
const src = (p) => readFileSync(join(root, p), 'utf8')
const git = (cwd, args) => execFileSync('git', ['-c', 'user.email=t@t.local', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' })
/** exit code of git check-ignore: 0 = ignored, 1 = not ignored */
function ignored(repo, rel) {
  try {
    execFileSync('git', ['check-ignore', '-q', rel], { cwd: repo, stdio: 'ignore' })
    return true
  } catch (e) {
    if (e.status === 1) return false
    throw e
  }
}

/* ======================================================= 57/1 gitignore */

const undoPaths = await import('../src/main/domains/safety/internal/undoPaths.ts')
const gitScm = await import('../src/main/domains/documents/internal/gitScm.ts')
const scmShared = await import('../src/shared/scm.ts')

function fixtureRepo(name) {
  const repo = join(tmpRoot, name)
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'README.md'), 'r\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'init'])
  return repo
}
function purrTree(repo) {
  mkdirSync(join(repo, '.purr', 'undo', 'run-1', 'files'), { recursive: true })
  mkdirSync(join(repo, '.purr', 'skills', 'x', 'scripts'), { recursive: true })
  writeFileSync(join(repo, '.purr', 'instructions.md'), 'be brief\n')
  writeFileSync(join(repo, '.purr', 'skills', 'x', 'SKILL.md'), '---\nname: x\ndescription: d\n---\nbody\n')
  writeFileSync(join(repo, '.purr', 'skills', 'x', 'scripts', 'run.py'), 'print(1)\n')
  writeFileSync(join(repo, '.purr', 'undo', 'run-1', 'manifest.json'), '{}')
  writeFileSync(join(repo, '.purr', 'undo', 'run-1', 'files', '1.bak'), 'old')
  writeFileSync(join(repo, '.purr', 'cache.json'), '{}')
}

await check('57/1: the generated .purr/.gitignore un-ignores instructions.md and skills/** and keeps the state ignored (git check-ignore)', async () => {
  assert.equal(undoPaths.PURR_GITIGNORE_CONTENT, '*\n!instructions.md\n!skills/\n!skills/**\n')
  const repo = fixtureRepo('gi-fresh')
  purrTree(repo)
  await undoPaths.ensurePurrGitignore(repo)
  assert.equal(readFileSync(join(repo, '.purr', '.gitignore'), 'utf8'), undoPaths.PURR_GITIGNORE_CONTENT)
  // not ignored: committable
  assert.equal(ignored(repo, '.purr/instructions.md'), false, 'instructions.md is ignored')
  assert.equal(ignored(repo, '.purr/skills/x/SKILL.md'), false, 'skills/x/SKILL.md is ignored')
  assert.equal(ignored(repo, '.purr/skills/x/scripts/run.py'), false, 'a nested skill file is ignored')
  // ignored: the local state, the .gitignore itself
  assert.equal(ignored(repo, '.purr/undo/run-1/manifest.json'), true, 'undo/ is not ignored')
  assert.equal(ignored(repo, '.purr/undo/run-1/files/1.bak'), true)
  assert.equal(ignored(repo, '.purr/cache.json'), true)
  assert.equal(ignored(repo, '.purr/.gitignore'), true)
  // positive control of the fixture: the OLD content hid instructions.md
  const old = fixtureRepo('gi-oldcontent')
  purrTree(old)
  writeFileSync(join(old, '.purr', '.gitignore'), '*\n')
  assert.equal(ignored(old, '.purr/instructions.md'), true, 'the fixture is vacuous: * did not hide instructions.md')
  // a bare !skills/ without !skills/** would still hide the files inside (the row's caveat)
  writeFileSync(join(old, '.purr', '.gitignore'), '*\n!instructions.md\n!skills/\n')
  assert.equal(ignored(old, '.purr/skills/x/SKILL.md'), true, '* matches at every level: !skills/ alone must not be enough')
})

await check('57/1: purr\'s old .gitignore content is upgraded on the next touch; a user-edited one is left alone', async () => {
  const repo = fixtureRepo('gi-upgrade')
  purrTree(repo)
  writeFileSync(join(repo, '.purr', '.gitignore'), '*\n')
  await undoPaths.ensurePurrGitignore(repo)
  assert.equal(readFileSync(join(repo, '.purr', '.gitignore'), 'utf8'), undoPaths.PURR_GITIGNORE_CONTENT)
  assert.equal(ignored(repo, '.purr/instructions.md'), false)
  for (const custom of ['undo/\n', '*\n# mine\n', '*', '* \n']) {
    const r = fixtureRepo('gi-custom-' + Buffer.from(custom).toString('hex'))
    mkdirSync(join(r, '.purr'), { recursive: true })
    writeFileSync(join(r, '.purr', '.gitignore'), custom)
    await undoPaths.ensurePurrGitignore(r)
    assert.equal(readFileSync(join(r, '.purr', '.gitignore'), 'utf8'), custom, `a user file was rewritten: ${JSON.stringify(custom)}`)
  }
})

await check('57/1: Source control lists and Stage all stages instructions.md and skills/** but never the local state (with and without a .purr/.gitignore)', async () => {
  for (const withGi of [true, false]) {
    const repo = fixtureRepo('gi-stage-' + withGi)
    purrTree(repo)
    if (withGi) await undoPaths.ensurePurrGitignore(repo)
    const st = await gitScm.scmStatus(repo)
    const listed = st.changes.map((c) => c.path).sort()
    assert.ok(listed.includes('.purr/instructions.md'), `status misses instructions.md: ${listed}`)
    assert.ok(listed.includes('.purr/skills/x/SKILL.md'), `status misses the skill: ${listed}`)
    assert.ok(!listed.some((p) => p.startsWith('.purr/undo') || p === '.purr/cache.json' || p === '.purr/.gitignore'), `status lists state: ${listed}`)
    const r = await gitScm.scmStageAll(repo)
    assert.equal(r.ok, true, JSON.stringify(r))
    const staged = git(repo, ['diff', '--cached', '--name-only']).trim().split('\n').sort()
    assert.deepEqual(staged, ['.purr/instructions.md', '.purr/skills/x/SKILL.md', '.purr/skills/x/scripts/run.py'], `withGi=${withGi}`)
  }
  assert.equal(scmShared.isPurrStateRel('.purr/undo/run-1/manifest.json'), true)
  assert.equal(scmShared.isPurrStateRel('.purr/instructions.md'), false)
  assert.equal(scmShared.isPurrStateRel('.purr/skills/x/SKILL.md'), false)
  assert.equal(scmShared.isPurrStateRel('.purr/'), true)
  assert.equal(scmShared.isPurrCommittableRel('.purr/skillsx/a'), false)
  assert.equal(scmShared.isPurrCommittableRel('src/.purr/instructions.md'), false)
})

/* ======================================================= 57/2 demo sessions */

await check('57/2: no demo seed on a first run; existing sessions still render the old invoices block', () => {
  assert.equal(existsSync(join(root, 'src/renderer/src/domains/chat/internal/demo.ts')), false, 'demo.ts still exists')
  const all = []
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(ts|html)$/.test(e)) all.push([p, readFileSync(p, 'utf8')])
    }
  }
  walk(join(root, 'src'))
  for (const [p, t] of all) {
    assert.ok(!/seedDemoSessions/.test(t), `seedDemoSessions in ${p}`)
    assert.ok(!/Q3 invoices - data extraction|'Ideas & notes'/.test(t), `a demo session title in ${p}`)
  }
  const main = src('src/renderer/src/main.ts')
  const elseBranch = main.slice(main.indexOf('row 57 part 2 (owner decision'), main.indexOf('renderReasonMenu()\n  renderEngine()'))
  assert.match(elseBranch, /const first = newSession\(\)\n\s*state\.currentId = first\.id/)
  // row 87 item 3: the example link is gone - the empty chat offers nothing
  const msgs = src('src/renderer/src/domains/chat/internal/messages.ts')
  assert.ok(!/tryExampleLink|EXAMPLE_PROMPT|try-example/.test(msgs), 'the Try an example prompt link must be removed')
  assert.match(src('src/renderer/src/domains/chat/internal/legacyBlocks.ts'), /export const INVOICES/)
})

await check('87/3: the "Try an example prompt" link is gone from the empty chat (row 87 item 3)', () => {
  // the row updates this file's old assertion (the link existed) into an
  // absence assertion: the helper, its renderMessages call, EXAMPLE_PROMPT
  // and the data-role the runtime used to select it are all gone
  const msgs = src('src/renderer/src/domains/chat/internal/messages.ts')
  assert.ok(!/tryExampleLink/.test(msgs), 'tryExampleLink is still there')
  assert.ok(!/EXAMPLE_PROMPT/.test(msgs), 'EXAMPLE_PROMPT is still there')
  assert.ok(!/try-example/.test(msgs), 'the try-example role is still there')
  const main = src('src/renderer/src/main.ts')
  assert.ok(!/tryExampleLink|EXAMPLE_PROMPT/.test(main), 'main.ts still imports or uses the example prompt')
})

/* ======================================================= 57/3 labels */

await check('57/3: one label pair everywhere; the old wordings are gone from src/', () => {
  const ca = src('src/renderer/src/domains/providers/internal/connectActions.ts')
  assert.match(ca, /CONNECT_CLOUD_LABEL = 'Connect a cloud API'/)
  assert.match(ca, /SETUP_LOCAL_LABEL = 'Set up a local model'/)
  // the cloud button is appended first in every place
  assert.match(ca, /actions\.append\(cloud, local\)/)
  const users = ['src/renderer/src/domains/providers/internal/picker.ts', 'src/renderer/src/domains/chat/internal/messages.ts']
  const calls = users.map((p) => (src(p).match(/connectActionsRow\(/g) ?? []).length)
  assert.deepEqual(calls, [1, 2], 'picker (also the offline pill menu) + empty chat + failed send')
  const files = ['src/renderer/src/domains/providers/internal/picker.ts', 'src/renderer/src/domains/chat/internal/messages.ts', 'src/renderer/src/settingsView.ts', 'src/renderer/src/setupView.ts', 'src/renderer/index.html']
  for (const f of files) {
    const t = src(f)
    for (const old of ["'Set up an engine'", "'Connect External API'", "'Start / Install Local Model'", "textContent = 'Add connection'"]) {
      assert.ok(!t.includes(old), `${old} still in ${f}`)
    }
  }
})

/* ======================================================= 57/5a read gate */

const { ReadGate } = await import('../src/main/domains/documents/internal/readGate.ts')
const { realPathWithin } = await import('../src/main/domains/safety/internal/readContainment.ts')

const rg = join(tmpRoot, 'readgate')
const work = join(rg, 'work')
const outside = join(rg, 'outside')
const dataArea = join(rg, 'userdata', 'skills')
mkdirSync(join(work, 'sub'), { recursive: true })
mkdirSync(join(work, '.purr', 'undo'), { recursive: true })
mkdirSync(outside, { recursive: true })
mkdirSync(join(dataArea, 's1'), { recursive: true })
writeFileSync(join(work, 'a.txt'), 'in work\n')
writeFileSync(join(work, 'sub', 'b.md'), 'deep\n')
writeFileSync(join(work, '.purr', 'undo', 'x.bak'), 'backup\n')
writeFileSync(join(outside, 'secret.txt'), 'SECRET\n')
writeFileSync(join(outside, 'picked.csv'), 'a,b\n')
writeFileSync(join(outside, 'attached.txt'), 'att\n')
writeFileSync(join(dataArea, 's1', 'SKILL.md'), 'x\n')
writeFileSync(join(rg, 'userdata', 'purr-data.json'), '{}')
symlinkSync(outside, join(work, 'escape-dir'))
symlinkSync(join(outside, 'secret.txt'), join(work, 'escape-file.txt'))
symlinkSync(join(work, 'a.txt'), join(work, 'inner-link.txt'))
// a work folder the user reaches through a symlink (~/docs -> /data/docs)
symlinkSync(work, join(rg, 'work-link'))

await check('57/5a: realPathWithin: inside, the root itself and a root behind a symlink pass; traversal, outside and symlink escapes fail', async () => {
  assert.equal(await realPathWithin(work, join(work, 'a.txt')), true)
  assert.equal(await realPathWithin(work, work), true)
  assert.equal(await realPathWithin(work, join(work, 'inner-link.txt')), true, 'a link that stays inside is fine')
  assert.equal(await realPathWithin(join(rg, 'work-link'), join(rg, 'work-link', 'sub', 'b.md')), true)
  assert.equal(await realPathWithin(work, join(work, '..', 'outside', 'secret.txt')), false)
  assert.equal(await realPathWithin(work, join(outside, 'secret.txt')), false)
  assert.equal(await realPathWithin(work, join(work, 'escape-dir', 'secret.txt')), false)
  assert.equal(await realPathWithin(work, join(work, 'escape-file.txt')), false)
  assert.equal(await realPathWithin(work, join(work, 'escape-dir', 'missing.txt')), false, 'a missing path through an escaping link')
  assert.equal(await realPathWithin(work, join(work, 'missing.txt')), true, 'a missing path inside (the read then fails on its own)')
  assert.equal(await realPathWithin(work, 'relative.txt'), false)
})

await check('57/5a: the read gate admits picked files, persisted attachments, work folders (not .purr) and the data areas only', async () => {
  const gate = new ReadGate()
  const roots = { workRoots: [work], files: [join(outside, 'attached.txt')], dataRoots: [dataArea] }
  const none = { workRoots: [], files: [], dataRoots: [] }
  // normal reads still work
  assert.equal(await gate.allows(join(work, 'a.txt'), roots), true)
  assert.equal(await gate.allows(join(work, 'sub', 'b.md'), roots), true)
  assert.equal(await gate.allows(work, roots), true, 'fs:list-folder lists the work folder itself')
  assert.equal(await gate.allows(join(outside, 'attached.txt'), roots), true, 'a persisted attachment')
  assert.equal(await gate.allows(join(dataArea, 's1', 'SKILL.md'), roots), true, 'purr data area')
  gate.approveFile(join(outside, 'picked.csv'))
  assert.equal(await gate.allows(join(outside, 'picked.csv'), none), true, 'a dialog-picked / dropped file')
  // refusals: absolute outside, traversal, symlink escapes, .purr, a sibling of a picked file, the stores
  assert.equal(await gate.allows(join(outside, 'secret.txt'), roots), false)
  assert.equal(await gate.allows(`${work}/../outside/secret.txt`, roots), false)
  assert.equal(await gate.allows(`${work}/sub/../../outside/secret.txt`, roots), false)
  assert.equal(await gate.allows(join(work, 'escape-dir', 'secret.txt'), roots), false)
  assert.equal(await gate.allows(join(work, 'escape-file.txt'), roots), false)
  assert.equal(await gate.allows(join(work, '.purr', 'undo', 'x.bak'), roots), false)
  assert.equal(await gate.allows(join(work, '.PURR', 'undo', 'x.bak'), roots), false)
  assert.equal(await gate.allows(join(rg, 'userdata', 'purr-data.json'), roots), false, 'the store with the keys is no data area')
  assert.equal(await gate.allows('/etc/passwd', roots), false)
  assert.equal(await gate.allows('relative.txt', roots), false)
  assert.equal(await gate.allows(null, roots), false)
  assert.equal(await gate.allows(`${work}-other/x.txt`, roots), false)
  // a folder picked in this process becomes a root
  assert.equal(await gate.allows(join(outside, 'secret.txt'), none), false)
  gate.approveRoot(outside)
  assert.equal(await gate.allows(join(outside, 'secret.txt'), none), true)
})

await check('57/5a: every renderer read channel consults the read gate before reading', () => {
  const main = src('src/main/index.ts')
  const handler = (ch) => {
    const i = main.indexOf(`ipcMain.handle('${ch}'`)
    assert.ok(i >= 0, `no handler for ${ch}`)
    return main.slice(i, i + 260)
  }
  for (const [ch, call] of [['fs:read-file', 'files.readFileContent'], ['docs:parse', 'files.parseDocumentFile'], ['fs:stat', 'files.statFile'], ['fs:list-folder', 'files.listFolder']]) {
    const h = handler(ch)
    assert.ok(h.indexOf('await assertReadAllowed(path)') >= 0 && h.indexOf('await assertReadAllowed(path)') < h.indexOf(call), `${ch} reads before the gate`)
  }
  // row 59 part 2: the pickers approve through approvalActions (the gates
  // at once, then main's persisted record)
  assert.match(main.slice(main.indexOf("ipcMain.handle('fs:pick-files'"), main.indexOf("ipcMain.handle('fs:pick-files'") + 600), /approvePickedFiles\(picked\)/)
  assert.match(main.slice(main.indexOf("ipcMain.handle('fs:pick-folder'"), main.indexOf("ipcMain.handle('fs:pick-folder'") + 600), /approvePickedFolder\(picked\)/)
  assert.match(main, /ipcMain\.on\('fs:approve-dropped'[\s\S]{0,240}approvePickedFiles\(\[p\]\)/)
  const aa = src('src/main/domains/documents/internal/approvalActions.ts')
  assert.match(aa, /readGate\.approveFile\(p\)/)
  assert.match(aa, /readGate\.approveRoot\(p\)/)
  const agent = handler('agent:start') + main.slice(main.indexOf("ipcMain.handle('agent:start'"), main.indexOf("ipcMain.handle('agent:start'") + 700)
  assert.match(agent, /if \(await readAllowed\(p\)\) kept\.push\(p\)/)
  assert.match(agent, /req = \{ \.\.\.req, filePaths: kept \}/)
  assert.match(src('src/main/domains/documents/internal/projectsIpc.ts'), /approvePickedFolder\(picked\)/)
  assert.match(src('src/main/domains/extensions/internal/extensionsIpc.ts'), /assertReadAllowed\(folder\)\.then\(\(\) => importSkillFolder\(folder/)
  const pre = src('src/preload/index.ts')
  assert.match(pre, /ipcRenderer\.sendSync\('fs:approve-dropped', p\)/)
})

/* ======================================================= 57/5b keys main-only */

// the profile written by an older purr: one keyed connection, key in the file
const keyedFake = await new Promise((resolve) => {
  const seen = []
  const srv = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization ?? '' })
    if ((req.headers.authorization ?? '') !== `Bearer ${SEEDED_KEY}` && (req.headers.authorization ?? '') !== `Bearer ${NEW_KEY}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}')
      return
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'row57-model', context_length: 4096 }] }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}')
  })
  servers.push(srv)
  srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, seen }))
})
writeFileSync(join(userDataDir, 'purr-data.json'), JSON.stringify({
  version: 3,
  theme: 'dark',
  selectedModel: null,
  currentId: 's-1',
  sessions: [{ id: 's-1', title: 'old', files: [], messages: [], workFolder: null }],
  settings: { endpoints: [{ id: 'manual:row57', kind: 'openai', baseUrl: keyedFake.url, label: 'Row 57 keyed', detected: 'manual', online: false, apiKey: SEEDED_KEY }] },
  projects: [],
}))

const store = await import('../src/main/domains/memory/internal/store.ts')
const { regSettings, regStore } = await import('../src/main/domains/memory/internal/storeIpc.ts')
const { regEngine } = await import('../src/main/domains/providers/internal/engineIpc.ts')
const settingsShared = await import('../src/shared/settings.ts')
const H = globalThis.__row57Handlers
regSettings()
regStore()
regEngine((r) => r)
const invoke = (ch, ...args) => H.get(ch)({ sender: { id: 1, isDestroyed: () => true, send: () => {} } }, ...args)
const has = (obj, needle) => JSON.stringify(obj).includes(needle)
await store.loadState()

await check('57/5b: a key stored before row 57 is still in main and the probe of its connection uses it (migration)', async () => {
  assert.equal(store.getSettings().endpoints[0].apiKey, SEEDED_KEY)
  const probe = await invoke('engine:probe')
  const ep = probe.providers.find((p) => p.id === 'manual:row57')
  assert.ok(ep && ep.online === true, `the keyed connection is not online: ${JSON.stringify(probe.providers)}`)
  assert.ok(keyedFake.seen.some((s) => s.auth === `Bearer ${SEEDED_KEY}`), 'the probe did not send the stored key')
  assert.ok(probe.models.some((m) => m.name === 'row57-model'))
})

await check('57/5b: settings:get, store:get and engine:probe carry hasKey and never the key (deep scan)', async () => {
  const s = await invoke('settings:get')
  assert.equal(has(s, SEEDED_KEY), false, 'settings:get leaks the key')
  assert.equal(has(s, '"apiKey"'), false, 'settings:get carries an apiKey field')
  assert.equal(s.endpoints[0].hasKey, true)
  const st = await invoke('store:get')
  assert.equal(has(st, SEEDED_KEY), false, 'store:get leaks the key')
  assert.equal(st.settings.endpoints[0].hasKey, true)
  const probe = await invoke('engine:probe')
  assert.equal(has(probe, SEEDED_KEY), false, 'engine:probe leaks the key')
  assert.equal(probe.providers.find((p) => p.id === 'manual:row57')?.hasKey, true)
  const status = await invoke('engine:status')
  assert.equal(has(status, SEEDED_KEY), false, 'engine:status leaks the key')
  // positive control: the key IS in main and in the file
  assert.ok(readFileSync(join(userDataDir, 'purr-data.json'), 'utf8').includes(SEEDED_KEY))
})

await check('57/5b: settings:set round trip from the renderer view keeps the stored key; its answer carries no key', async () => {
  const view = await invoke('settings:get')
  const back = await invoke('settings:set', { ...view, maxSteps: 7 })
  assert.equal(has(back, SEEDED_KEY), false)
  assert.equal(back.endpoints[0].hasKey, true)
  assert.equal(store.getSettings().endpoints[0].apiKey, SEEDED_KEY, 'the stored key was lost')
  assert.equal(store.getSettings().maxSteps, 7)
  const file = readFileSync(join(userDataDir, 'purr-data.json'), 'utf8')
  assert.ok(!file.includes('"hasKey"') && !file.includes('"clearKey"'), 'hasKey/clearKey reached the file')
})

await check('57/5b: Test of an edited connection uses the stored key only for its own address', async () => {
  const ok = await invoke('engine:testEndpoint', { baseUrl: keyedFake.url, providerId: 'manual:row57' })
  assert.equal(ok.online, true, JSON.stringify(ok))
  const before = keyedFake.seen.length
  const other = await new Promise((resolve) => {
    const seen = []
    const srv = createServer((req, res) => { seen.push(req.headers.authorization ?? ''); res.writeHead(401).end('{}') })
    servers.push(srv)
    srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, seen }))
  })
  const r = await invoke('engine:testEndpoint', { baseUrl: other.url, providerId: 'manual:row57' })
  assert.equal(r.online, false)
  assert.ok(!other.seen.some((a) => a.includes(SEEDED_KEY)), 'the stored key went to another host')
  assert.ok(keyedFake.seen.length >= before)
})

await check('57/5b: Replace sends the new key once (merged), Remove clears it; neither answer carries a key', async () => {
  let view = await invoke('settings:get')
  const replaced = await invoke('settings:set', { ...view, endpoints: view.endpoints.map((e) => (e.id === 'manual:row57' ? { ...e, apiKey: NEW_KEY } : e)) })
  assert.equal(has(replaced, NEW_KEY), false)
  assert.equal(replaced.endpoints[0].hasKey, true)
  assert.equal(store.getSettings().endpoints[0].apiKey, NEW_KEY)
  const probe = await invoke('engine:probe')
  assert.ok(probe.providers.some((p) => p.id === 'manual:row57' && p.online), 'the replaced key does not work')
  assert.ok(keyedFake.seen.some((s) => s.auth === `Bearer ${NEW_KEY}`))
  view = await invoke('settings:get')
  const removed = await invoke('settings:set', { ...view, endpoints: view.endpoints.map((e) => (e.id === 'manual:row57' ? { ...e, clearKey: true } : e)) })
  assert.equal(removed.endpoints[0].hasKey, undefined)
  assert.equal(store.getSettings().endpoints[0].apiKey, undefined)
  assert.ok(!readFileSync(join(userDataDir, 'purr-data.json'), 'utf8').includes(NEW_KEY), 'the removed key is still in the file')
})

await check('57/5b: a stored key never follows its connection to another host; a preset keeps it on its root', () => {
  const stored = [
    { id: 'a', kind: 'openai', baseUrl: 'http://192.0.2.5:8091', label: 'a', detected: 'manual', online: false, apiKey: 'K-A' },
    { id: 'p', kind: 'openai', baseUrl: 'https://api.openai.com/v1', label: 'p', detected: 'manual', online: false, apiKey: 'K-P', preset: 'openai' },
  ]
  const merged = (eps) => settingsShared.mergeEndpointKeys({ endpoints: eps }, stored).endpoints
  assert.equal(merged([{ id: 'a', baseUrl: 'http://192.0.2.5:8091/v1' }])[0].apiKey, 'K-A', 'same origin keeps it')
  assert.equal(merged([{ id: 'a', baseUrl: 'http://evil.example:8091' }])[0].apiKey, undefined, 'another host must drop it')
  assert.equal(merged([{ id: 'a', baseUrl: 'http://192.0.2.5:9999' }])[0].apiKey, undefined, 'another port must drop it')
  assert.equal(merged([{ id: 'p', baseUrl: 'https://api.openai.com/v1', preset: 'openai' }])[0].apiKey, 'K-P')
  assert.equal(merged([{ id: 'p', baseUrl: 'http://x', preset: 'deepseek' }])[0].apiKey, undefined, 'another preset must drop it')
  assert.equal(merged([{ id: 'b', baseUrl: 'http://192.0.2.5:8091' }])[0].apiKey, undefined, 'another id never inherits')
  assert.equal(merged([{ id: 'a', baseUrl: 'http://192.0.2.5:8091', hasKey: true, clearKey: true }])[0].hasKey, undefined)
  const red = settingsShared.redactSettings({ ...settingsShared.DEFAULT_SETTINGS, endpoints: stored })
  assert.ok(!JSON.stringify(red).includes('K-A') && !JSON.stringify(red).includes('K-P'))
  assert.deepEqual(red.endpoints.map((e) => e.hasKey), [true, true])
})

await check('57/5b: the renderer never reads a key: no apiKey read in the renderer, the wizard shows Key set with Replace / Remove', () => {
  const sv = src('src/renderer/src/settingsView.ts')
  assert.ok(!/\.apiKey\b(?!\s*=)/.test(sv.replace(/next\.apiKey = apiKey/g, '')), 'the renderer reads an apiKey')
  assert.match(sv, /'Key saved'/) // row 83: the mockup's wording
  assert.match(sv, /'cw-key-replace'/)
  assert.match(sv, /'cw-key-remove'/)
  assert.match(sv, /next\.clearKey = true/)
  assert.match(sv, /key: '' \}\n\s*: \{ address: '', name: '', key: '' \}/)
  // the provider calls run in main and never take a key from a renderer request
  const pc = src('src/shared/contracts/providers.ts')
  const chatReq = pc.slice(pc.indexOf('export interface ChatRequest'), pc.indexOf('}', pc.indexOf('export interface ChatRequest')))
  assert.ok(!/apiKey/.test(chatReq), 'ChatRequest carries a key')
  assert.ok(!/apiKey/.test(src('src/shared/contracts/agent.ts')), 'AgentStartRequest carries a key')
})

await check('57/5a: skills:import reads only a folder the read gate admits', async () => {
  const { regSkills } = await import('../src/main/domains/extensions/internal/extensionsIpc.ts')
  const { readGate } = await import('../src/main/domains/documents/internal/readGate.ts')
  regSkills()
  const folder = join(tmpRoot, 'skill-src', 'my-skill')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'SKILL.md'), '---\nname: my-skill\ndescription: A test skill.\n---\nBody.\n')
  let refused = ''
  try { await invoke('skills:import', { folder }) } catch (e) { refused = String(e.message) }
  assert.match(refused, /Read refused/, 'an unpicked folder was imported')
  assert.equal(existsSync(join(userDataDir, 'skills', 'my-skill')), false)
  readGate.approveRoot(folder) // what fs:pick-folder does
  const ok = await invoke('skills:import', { folder })
  assert.equal(ok.name, 'my-skill')
  assert.equal(existsSync(join(userDataDir, 'skills', 'my-skill', 'SKILL.md')), true)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('OWNER_DECISIONS_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_OWNER_DECISIONS_TESTS_PASSED')
process.exit(0)
