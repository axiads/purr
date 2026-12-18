#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 59 part 2 (row 57 decision 2, owner follow-up of 2026-12-16): the read
 * and write gates no longer trust the persisted state the renderer writes.
 * Approvals of folders and files come only from main-side user actions (the
 * folder and file pickers, drops the preload reports, projects:pick) and
 * live in main's own record (the store's main-owned `approvals` section).
 *
 *   59/2a  a store:save adding an unapproved work folder (and an attached
 *          file outside it) does not make it readable or writable; nor does
 *          an `approvals` field smuggled into the store:save payload; the
 *          explorer, the undo and projects:add refuse it with the clear
 *          message (needsFolder for the Explorer's Choose folder).
 *   59/2b  the picker approval does: projects:pick (and what fs:pick-folder /
 *          fs:pick-files call) approve in main's persisted record, readable
 *          and writable at once, still there in the file, never sent back
 *          through store:get.
 *   59/2c  the migration approves the roots, files and models folder of a
 *          pre-row-59 file exactly once: the marker is written, a later
 *          edit of the file (or a later store:save) is never approved by it;
 *          a fresh profile gets the marker with its first write.
 *   59/2d  the start-of-process pruning keeps what the state references.
 *   59/2e  the wiring: every picker handler approves through
 *          approvalActions, the agent loop refuses an unapproved folder, the
 *          hidden-test-mode dialog queues exist only under PURR_TEST_HIDDEN.
 *
 * Temporary directories only; the owner's profile (~/.config/purr) is never
 * read. The electron stub records the IPC handlers so the real handlers of
 * storeIpc / projectsIpc / explorerIpc are called. Zero dependencies.
 * Run: node scripts/test-approvals.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { homedir } from 'node:os'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'purr-row59b-'))
const userDataDir = join(tmpRoot, 'userdata')
mkdirSync(userDataDir, { recursive: true })

const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, getVersion: () => '0.0.0-test' }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePaths: [] }) }
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
globalThis.__row59Handlers = globalThis.__row59Handlers ?? new Map()
export const ipcMain = { handle: (c, f) => { globalThis.__row59Handlers.set(c, f) }, on: () => {} }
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
process.on('exit', () => {
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* n/a */ }
})
const root = fileURLToPath(new URL('..', import.meta.url))
const src = (p) => readFileSync(join(root, p), 'utf8')
const invoke = (ch, ...args) => {
  const h = globalThis.__row59Handlers.get(ch)
  if (!h) throw new Error(`no handler for ${ch}`)
  return h({ sender: { id: 1 } }, ...args)
}
const storeFile = join(userDataDir, 'purr-data.json')
const readStore = () => JSON.parse(readFileSync(storeFile, 'utf8'))

// the folders of the scenario, all real directories under the temp root
const dir = (name) => {
  const p = join(tmpRoot, name)
  mkdirSync(p, { recursive: true })
  writeFileSync(join(p, 'a.txt'), `${name}\n`)
  return p
}
const oldWork = dir('old-work')        // a pre-row-59 session folder
const oldProject = dir('old-project')  // a pre-row-59 project root
const oldModels = dir('old-models')    // a pre-row-59 custom models folder
const oldOutside = dir('old-outside')  // holds a pre-row-59 attached file
const injected = dir('injected')       // what a compromised renderer writes
const injected2 = dir('injected-two')
const injected3 = dir('injected-three')
const lateEdit = dir('late-edit')      // added to the file after the migration
const picked = dir('picked')           // what the folder dialog returns
const pickedFiles = dir('picked-files')

// a profile written before row 59: no approvals section, no marker
writeFileSync(storeFile, JSON.stringify({
  version: 3, theme: 'dark', selectedModel: null, currentId: 's-old',
  sessions: [
    { id: 's-old', title: 'Old', files: [join(oldOutside, 'a.txt')], messages: [], workFolder: oldWork, created: 1 },
    { id: 's-proj', title: 'In project', files: [], messages: [], workFolder: null, projectId: 'proj-old', created: 2 },
  ],
  // computerAccess off: these checks are about the record, not the switch (on by default since 0.1.4)
  settings: { modelsDir: oldModels, computerAccess: false },
  projects: [{ id: 'proj-old', name: 'Old project', rootFolder: oldProject, createdAt: 1 }],
  migrations: ['v1-to-v2', 'v2-to-v3'],
}, null, 2))

const store = await import('../src/main/domains/memory/internal/store.ts')
const approvals = await import('../src/main/domains/memory/internal/approvals.ts')
const { regStore } = await import('../src/main/domains/memory/internal/storeIpc.ts')
const { regProjects } = await import('../src/main/domains/documents/internal/projectsIpc.ts')
const { regExplorer, workFolderForSession } = await import('../src/main/domains/documents/internal/explorerIpc.ts')
const { readAllowed } = await import('../src/main/domains/documents/internal/readAccess.ts')
const { persistedWorkRoots } = await import('../src/main/domains/documents/internal/writeRoots.ts')
const { WriteGate } = await import('../src/main/domains/documents/internal/writeGate.ts')
const { approvePickedFiles, approvePickedFolder } = await import('../src/main/domains/documents/internal/approvalActions.ts')
const { handleUndoRequest, handleRunDiffRequest } = await import('../src/main/domains/agent-runtime/internal/agentUndo.ts')

let queued = []
regStore()
regProjects(() => (queued.length > 0 ? queued.shift() : undefined))
regExplorer()

/** writable through fs:write-file: a fresh gate (no in-process picks) over the persisted roots */
const writable = async (p) => new WriteGate().allows(p, await persistedWorkRoots())

/* ======================================================= 59/2c migration */

await check('59/2c: the first load approves every root, file and models folder of a pre-row-59 file; main\'s first write carries the marker', async () => {
  const before = readFileSync(storeFile, 'utf8')
  const st = await invoke('store:get')
  assert.ok(st && Array.isArray(st.sessions))
  const a = store.getApprovals()
  for (const f of [oldWork, oldProject, oldModels]) assert.ok(a.roots.includes(f), `root ${f} not approved`)
  assert.ok(a.files.includes(join(oldOutside, 'a.txt')), 'the attached file is not approved')
  // reading alone rewrites nothing; a re-read of the unchanged file migrates to the same record
  assert.equal(readFileSync(storeFile, 'utf8'), before, 'the read rewrote the file')
  await store.loadState()
  assert.deepEqual(store.getApprovals(), a)
  // the renderer's first store:save (what the app does right after boot) lands the record and the marker
  await invoke('store:save', st)
  const disk = readStore()
  assert.ok(disk.migrations.includes(approvals.MIGRATION_APPROVALS), 'the marker is not on disk')
  assert.deepEqual(disk.approvals.roots.sort(), [oldModels, oldProject, oldWork].sort())
  // the owner loses nothing: every pre-row-59 read and write still works
  assert.equal(await readAllowed(join(oldWork, 'a.txt')), true)
  assert.equal(await readAllowed(join(oldProject, 'a.txt')), true)
  assert.equal(await readAllowed(join(oldOutside, 'a.txt')), true, 'the attached file')
  assert.equal(await readAllowed(join(oldModels, 'a.txt')), true, 'the custom models folder')
  assert.equal(await writable(join(oldWork, 'out.csv')), true)
  assert.equal(await writable(join(oldProject, 'out.csv')), true)
  assert.equal(await workFolderForSession('s-old'), oldWork)
  assert.equal(await workFolderForSession('s-proj'), oldProject)
  // store:get never hands the record to the renderer
  assert.equal('approvals' in st, false, 'store:get carries the approval record')
})

/* ======================================================= 59/2a store:save */

await check('59/2a: a store:save adding an unapproved work folder and file does not make them readable or writable', async () => {
  const s = await invoke('store:get')
  await invoke('store:save', {
    ...s,
    sessions: [...s.sessions, { id: 's-evil', title: 'Injected', files: [join(injected2, 'a.txt')], messages: [], workFolder: injected, created: 3 }],
    // a smuggled record and marker change nothing: main writes its own
    approvals: { roots: ['/', injected, injected2], files: [join(injected2, 'a.txt')] },
    migrations: [],
  })
  assert.equal(await readAllowed(join(injected, 'a.txt')), false, 'readable')
  assert.equal(await readAllowed(injected), false, 'listable')
  assert.equal(await readAllowed(join(injected2, 'a.txt')), false, 'the injected attachment is readable')
  assert.equal(await readAllowed('/etc/hostname'), false)
  assert.equal(await writable(join(injected, 'out.csv')), false, 'writable')
  const disk = readStore()
  assert.equal(disk.approvals.roots.includes(injected), false, 'the smuggled record reached the file')
  assert.equal(disk.approvals.roots.includes('/'), false)
  assert.ok(disk.migrations.includes(approvals.MIGRATION_APPROVALS), 'the payload removed the marker')
  assert.ok(disk.sessions.some((x) => x.id === 's-evil'), 'the session itself is still saved and shown')
})

await check('59/2a: the session is shown but the explorer, the undo and the run diff refuse its folder with the clear message', async () => {
  let thrown = null
  try { await workFolderForSession('s-evil') } catch (e) { thrown = e }
  assert.ok(thrown instanceof Error && /not chosen in purr's folder picker/.test(thrown.message) && /Choose folder/.test(thrown.message), String(thrown))
  const list = await invoke('explorer:list', { sessionId: 's-evil', rel: '' })
  assert.deepEqual(list.entries, [])
  assert.equal(list.needsFolder, true, 'the Explorer is not told to offer Choose folder')
  assert.match(list.error, /Choose folder/)
  const read = await invoke('explorer:read', { sessionId: 's-evil', rel: 'a.txt' })
  assert.notEqual(read.kind, 'text', 'explorer:read read the injected folder')
  const save = await invoke('explorer:save', { sessionId: 's-evil', rel: 'b.txt', content: 'x' })
  assert.equal(save.ok, false, 'explorer:save wrote into the injected folder')
  const undo = await handleUndoRequest({ runId: 'run-12345678-1234-1234-1234-123456789abc', sessionId: 's-evil' })
  assert.equal(undo.ok, false)
  assert.match(undo.error ?? undo.message ?? JSON.stringify(undo), /not chosen in purr's folder picker/)
  const diff = await handleRunDiffRequest({ runId: 'run-12345678-1234-1234-1234-123456789abc', sessionId: 's-evil', rel: 'a.txt' })
  assert.equal(diff.ok, false)
  assert.match(diff.error, /not chosen in purr's folder picker/)
  // a normal session is not affected
  const ok = await invoke('explorer:list', { sessionId: 's-old', rel: '' })
  assert.equal(ok.error, null)
  assert.ok(ok.entries.some((e) => e.name === 'a.txt'))
})

await check('59/2a: projects:add refuses a root the renderer sends without the picker', async () => {
  let err = ''
  try { await invoke('projects:add', { rootFolder: injected }) } catch (e) { err = String(e.message) }
  assert.match(err, /folder picker/)
  assert.equal(store.getProjects().some((p) => p.rootFolder === injected), false)
  assert.equal(await readAllowed(join(injected, 'a.txt')), false)
})

/* ======================================================= 59/2b pickers */

await check('59/2b: the picker approval does: projects:pick approves in main, projects:add then works, readable and writable', async () => {
  queued = [picked]
  const got = await invoke('projects:pick')
  assert.equal(got, picked)
  const proj = await invoke('projects:add', { rootFolder: picked })
  assert.equal(proj.rootFolder, picked)
  assert.equal(await readAllowed(join(picked, 'a.txt')), true)
  assert.equal(await writable(join(picked, 'out.csv')), true)
  assert.ok(readStore().approvals.roots.includes(picked), 'the approval is not persisted')
  assert.equal('approvals' in (await invoke('store:get')), false)
  // a cancelled dialog approves nothing
  queued = [null]
  assert.equal(await invoke('projects:pick'), null)
})

await check('59/2b: the folder dialog (fs:pick-folder) re-approves a refused session folder: it opens again', async () => {
  await approvePickedFolder(injected) // what fs:pick-folder does with the dialog's answer
  assert.equal(await workFolderForSession('s-evil'), injected)
  assert.equal(await readAllowed(join(injected, 'a.txt')), true)
  assert.equal(await writable(join(injected, 'out.csv')), true)
  // the injected attachment outside it stays refused: only picked or dropped files
  assert.equal(await readAllowed(join(injected2, 'a.txt')), false)
  await approvePickedFiles([join(injected2, 'a.txt')]) // fs:pick-files / a drop
  assert.equal(await readAllowed(join(injected2, 'a.txt')), true)
  assert.equal(await readAllowed(join(injected2, 'other.txt')), false, 'a picked file approves no sibling')
  const disk = readStore()
  assert.ok(disk.approvals.files.includes(join(injected2, 'a.txt')))
  // and a picked file not attached anywhere is still exact-only
  await approvePickedFiles([join(pickedFiles, 'a.txt')])
  assert.equal(await readAllowed(join(pickedFiles, 'a.txt')), true)
  assert.equal(await writable(join(pickedFiles, 'a.txt')), false, 'a picked file is no write root')
})

/* ======================================================= 59/2c exactly once */

await check('59/2c: the migration runs exactly once: a later edit of the file is never approved by it', async () => {
  const disk = readStore()
  disk.sessions.push({ id: 's-late', title: 'Late', files: [], messages: [], workFolder: lateEdit, created: 4 })
  writeFileSync(storeFile, JSON.stringify(disk, null, 2))
  await store.loadState()
  assert.equal(store.getApprovals().roots.includes(lateEdit), false, 'the migration ran a second time')
  assert.equal(await readAllowed(join(lateEdit, 'a.txt')), false)
  let thrown = null
  try { await workFolderForSession('s-late') } catch (e) { thrown = e }
  assert.ok(thrown instanceof Error, 'the late session folder opened')
  // the pre-row-59 approvals are still there
  assert.equal(await readAllowed(join(oldWork, 'a.txt')), true)
  // pure: a state that already carries the marker never reaches migrateApprovals;
  // migrateApprovals itself adds, never drops
  const m = approvals.migrateApprovals({ sessions: [{ id: 'x', workFolder: lateEdit }] }, { roots: [picked], files: [] })
  assert.deepEqual(m.roots.sort(), [lateEdit, picked].sort())
})

await check('59/2c: a fresh profile gets the marker with its first write, so nothing it saves later is migrated', async () => {
  rmSync(storeFile, { force: true })
  assert.equal(await store.loadState(), null)
  // 0.1.4: Computer access is on by default, so a fresh profile approves home and nothing else
  const H = { roots: [homedir()], files: [] }
  assert.deepEqual(store.getApprovals(), H)
  await store.saveState({ version: 3, theme: 'dark', selectedModel: null, currentId: 'n', sessions: [{ id: 'n', title: 'n', files: [], messages: [], workFolder: injected3, created: 5 }] })
  const disk = readStore()
  assert.ok(disk.migrations.includes(approvals.MIGRATION_APPROVALS))
  assert.deepEqual(disk.approvals, H)
  await store.loadState()
  assert.deepEqual(store.getApprovals(), H, 'the fresh profile was migrated')
  assert.equal(await readAllowed(join(injected3, 'a.txt')), false)
  assert.equal(await writable(join(injected3, 'out.csv')), false)
})

/* ======================================================= 59/2d pruning */

await check('59/2d: pruning keeps the roots and files the state references, drops the rest, never adds', () => {
  const a = { roots: [oldWork, oldProject, picked, '/tmp/gone'], files: [join(oldOutside, 'a.txt'), '/tmp/gone.txt'] }
  const state = {
    sessions: [
      { id: '1', workFolder: join(oldWork, 'sub'), files: [join(oldOutside, 'a.txt')] },
      { id: '2', workFolder: null, projectId: 'p' },
      { id: '3', workFolder: lateEdit, files: [] },
    ],
    projects: [{ id: 'p', rootFolder: oldProject }],
  }
  const p = approvals.pruneApprovals(a, state)
  assert.deepEqual(p.roots.sort(), [oldProject, oldWork].sort())
  assert.deepEqual(p.files, [join(oldOutside, 'a.txt')])
  assert.equal(approvals.folderApproved(lateEdit, p), false)
  assert.equal(approvals.folderApproved(join(oldWork, 'sub'), p), true)
  assert.equal(approvals.folderApproved(`${oldWork}-sibling`, p), false)
  assert.equal(approvals.folderApproved('relative', p), false)
  assert.deepEqual(approvals.normalizeApprovals({ roots: ['rel', 7, '/a/../b', '/b'], files: 'x' }), { roots: ['/b'], files: [] })
})

/* ======================================================= 59/2e wiring */

await check('59/2e: every picker handler approves through approvalActions; the dialog queues exist only in hidden test mode', () => {
  const main = src('src/main/index.ts')
  const handler = (ch, on = false) => {
    const i = main.indexOf(on ? `ipcMain.on('${ch}'` : `ipcMain.handle('${ch}'`)
    assert.ok(i >= 0, `no handler for ${ch}`)
    return main.slice(i, i + 700)
  }
  assert.match(handler('fs:pick-folder'), /await approvePickedFolder\(picked\)/)
  assert.match(handler('fs:pick-files'), /await approvePickedFiles\(picked\)/)
  assert.match(handler('fs:approve-dropped', true), /approvePickedFiles\(\[p\]\)/)
  assert.ok(!/readGate\.approve|writeGate\.approveRoot/.test(main), 'a picker approves around main\'s record')
  const q = main.indexOf("ipcMain.handle('fs:test-queue-pick-files'")
  const guard = main.lastIndexOf('if (hiddenTestMode) {', q)
  assert.ok(q > 0 && guard > 0 && q - guard < 900, 'fs:test-queue-pick-files outside the hidden-mode guard')
  assert.match(main, /regProjects\(hiddenTestMode \? /)
  const pj = src('src/main/domains/documents/internal/projectsIpc.ts')
  assert.match(pj, /await approvePickedFolder\(picked\)/)
  const pre = src('src/preload/index.ts')
  assert.match(pre, /process\.env\['PURR_TEST_HIDDEN'\] === '1'\s*\n?\s*\?\s*\{\s*testQueuePickFolder[\s\S]{0,300}testQueuePickFiles/)
  // the renderer-written state reaches the gates only through the record
  const wr = src('src/main/domains/documents/internal/writeRoots.ts')
  assert.equal((wr.match(/folderApproved\(/g) ?? []).length, 4)
  assert.match(wr, /fileApproved\(a, approvals\)/)
  // the agent loop refuses an unapproved folder before any tool or checkpoint
  const loop = src('src/main/domains/agent-runtime/internal/loop.ts')
  const gate = loop.indexOf('!folderApproved(ctx.workFolder, getApprovals())')
  assert.ok(gate > 0 && gate < loop.indexOf('new RunCheckpoint(workFolderForCheckpoint'), 'the loop checks the folder after the checkpoint')
  // a custom models folder is a read root only once approved
  assert.match(src('src/main/domains/documents/internal/readAccess.ts'), /isFolderApproved\(custom\)/)
  // saveState writes main's record, never the argument's
  const st = src('src/main/domains/memory/internal/store.ts')
  assert.match(st, /approvals: approvalsCache,/)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('APPROVALS_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_APPROVALS_TESTS_PASSED')
process.exit(0)
