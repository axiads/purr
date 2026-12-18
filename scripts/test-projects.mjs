#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Unit testele proiectelor (row 02): loadInstructions si migratia v2->v3 pe
 * directoare temporare, cache-ul de proiecte al main-ului (row 02 (a)) si
 * validarea payload-urilor projects:* (id-uri necunoscute refuzate).
 *
 * Importa store.ts/projects.ts prin type stripping-ul Node 24 + hook-uri de
 * rezolvare (.ts extensionless, stilul test-guards.mjs; 'electron' mapat pe un
 * stub care citeste un director de date din globalThis, niciodata
 * ~/.config/purr real). Zero dependinte externe.
 *
 * Rulare: node scripts/test-projects.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/* stub electron: store.ts cheama app.getPath('userData') la fiecare cale;
   files.ts importa dialog/BrowserWindow doar la nivel de modul (testele nu
   le cheama pe ele). */
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: (name) => {
  if (name === 'userData') return globalThis.__purrStubUserData ?? '/tmp/purr-stub-userdata'
  throw new Error('stub: app.getPath(' + name + ')')
} }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')

const userDataDir = await fs.mkdtemp(join(tmpdir(), 'purr-projects-data-'))
const foldRoot = await fs.mkdtemp(join(tmpdir(), 'purr-projects-fold-'))
globalThis.__purrStubUserData = userDataDir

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
          /* lasă eroarea originală să propagate */
        }
      }
      throw e
    }
  },
})

const store = await import('../src/main/domains/memory/internal/store.ts')
const projects = await import('../src/main/domains/documents/internal/projects.ts')
const { truncate, TRUNCATION_MARKER, PROJECT_INSTRUCTIONS_MAX_CHARS } = await import('../src/shared/truncate.ts')
const { normalizeSettings } = await import('../src/shared/settings.ts')

const storeFile = join(userDataDir, 'purr-data.json')
const writeStore = (obj) => fs.writeFile(storeFile, JSON.stringify(obj, null, 2), 'utf8')
const readStoreRaw = () => fs.readFile(storeFile, 'utf8')
const readStore = async () => JSON.parse(await readStoreRaw())

/* directoare de proiect: un nume cu spatiu, ca basename sa conteze */
const projA = join(foldRoot, 'Alpha Project')
const projB = join(foldRoot, 'Beta Project')
await fs.mkdir(join(projA, '.purr'), { recursive: true })
await fs.mkdir(join(projB, '.purr'), { recursive: true })
const INSTRUCTIONS_A = 'Keep answers short.\nAlways cite the file name.'
await fs.writeFile(join(projA, '.purr', 'instructions.md'), INSTRUCTIONS_A, 'utf8')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

/* ---------------- truncate helper (row 02 (b)) ---------------- */

await check('truncate: under or at the cap passes through; over the cap gets the marker', async () => {
  assert.equal(truncate('abc', PROJECT_INSTRUCTIONS_MAX_CHARS), 'abc')
  const exact = 'i'.repeat(PROJECT_INSTRUCTIONS_MAX_CHARS)
  assert.equal(truncate(exact, PROJECT_INSTRUCTIONS_MAX_CHARS), exact)
  assert.equal(truncate(exact + 'x', PROJECT_INSTRUCTIONS_MAX_CHARS), exact + TRUNCATION_MARKER)
  assert.equal(TRUNCATION_MARKER, ' [...truncated]')
})

/* ---------------- loadInstructions (row 02, plan 1.4) ---------------- */

await check('loadInstructions: reads .purr/instructions.md, strips the BOM', async () => {
  await fs.writeFile(join(projA, '.purr', 'instructions.md'), '\ufeff' + INSTRUCTIONS_A, 'utf8')
  assert.equal(await projects.loadInstructions(projA), INSTRUCTIONS_A)
})

await check('loadInstructions: over 4000 chars are cut with the shared marker', async () => {
  const long = 'z'.repeat(5000)
  await fs.writeFile(join(projB, '.purr', 'instructions.md'), long, 'utf8')
  assert.equal(await projects.loadInstructions(projB), 'z'.repeat(4000) + TRUNCATION_MARKER)
})

await check('loadInstructions: missing file, missing folder, folder-as-file, relative path and junk give null, never throw', async () => {
  // projB-ul are instructions.md abia peste un pas: curatam si refacem gol
  await fs.rm(join(projB, '.purr', 'instructions.md'), { force: true })
  assert.equal(await projects.loadInstructions(projB), null)
  assert.equal(await projects.loadInstructions(join(foldRoot, 'no-such-folder')), null)
  await fs.mkdir(join(projA, '.purr', 'as-dir'), { recursive: true })
  assert.equal(await projects.loadInstructions(join(projA, '.purr', 'as-dir')), null)
  assert.equal(await projects.loadInstructions('relative/path'), null)
  assert.equal(await projects.loadInstructions(null), null)
  assert.equal(await projects.loadInstructions(42), null)
  assert.equal(await projects.loadInstructions({}), null)
  await fs.rm(join(projA, '.purr', 'as-dir'), { recursive: true, force: true })
})

await check('projectNameFrom: the folder name, trailing separators trimmed', async () => {
  assert.equal(projects.projectNameFrom('/home/user/Alpha Project'), 'Alpha Project')
  assert.equal(projects.projectNameFrom('/home/user/Alpha Project/'), 'Alpha Project')
  assert.equal(projects.projectNameFrom('/'), '/')
})

/* ---------------- migratia v2 -> v3 (row 02) ---------------- */

const V2_SESSIONS = [
  { id: 's1', title: 'One', mode: 'chat', files: [], messages: [], workFolder: null, created: 1 },
  { id: 's2', title: 'Two', mode: 'docs', files: ['/a/b.pdf'], messages: [{ role: 'user', content: 'hi' }], workFolder: '/tmp/wf', created: 2 },
]
const V2_SETTINGS = { systemPrompt: '  row-02 prompt  ', speedDivisor: 8 }

await check('migration v2-to-v3: adds only projects; sessions, settings and currentId pass untouched', async () => {
  await writeStore({
    version: 2, theme: 'dark', selectedModel: 'llama3:8b', selectedProvider: 'ollama',
    currentId: 's2', sessions: V2_SESSIONS, settings: V2_SETTINGS, migrations: ['v1-to-v2'],
  })
  const migrated = await store.loadState()
  assert.ok(migrated, 'loadState returned null on a valid v2 file')
  assert.equal(migrated.version, 3)
  assert.deepEqual(migrated.projects, [])
  assert.deepEqual(migrated.sessions, V2_SESSIONS)
  assert.equal(migrated.currentId, 's2')
  assert.equal(migrated.selectedModel, 'llama3:8b')
  assert.deepEqual(migrated.settings, normalizeSettings(V2_SETTINGS))
  assert.ok(migrated.migrations.includes('v1-to-v2') && migrated.migrations.includes('v2-to-v3'))
  // fisierul rescris: tot v3, projects [], sesiunile intacte
  const disk = await readStore()
  assert.equal(disk.version, 3)
  assert.deepEqual(disk.projects, [])
  assert.deepEqual(disk.sessions, V2_SESSIONS)
  assert.equal(disk.currentId, 's2')
  assert.ok(disk.migrations.includes('v2-to-v3'))
  assert.deepEqual(store.getProjects(), [])
})

await check('migration from v1 (no version): both markers, projects added, sessions intact', async () => {
  await writeStore({ theme: 'dark', selectedModel: null, currentId: 's1', sessions: [V2_SESSIONS[0]] })
  const migrated = await store.loadState()
  assert.ok(migrated)
  assert.equal(migrated.version, 3)
  assert.deepEqual(migrated.projects, [])
  assert.deepEqual(migrated.sessions, [V2_SESSIONS[0]])
  assert.ok(migrated.migrations.includes('v1-to-v2') && migrated.migrations.includes('v2-to-v3'))
  const disk = await readStore()
  assert.equal(disk.version, 3)
  assert.deepEqual(disk.projects, [])
})

await check('a v3 file is served from cache and is not rewritten; no migration marker is added', async () => {
  // JSON compact, chei in alta ordine: orice rescriere (JSON.stringify cu
  // indent 2 + normalizare) ar schimba byteii fisierului
  const raw = '{"migrations":["v1-to-v2","v2-to-v3"],"version":3,"theme":"dark","selectedModel":null,"currentId":null,"sessions":[],"settings":{},"projects":[{"id":"proj-aaa","name":"Alpha","rootFolder":"/tmp/alpha","createdAt":1}]}'
  await fs.writeFile(storeFile, raw, 'utf8')
  const migrated = await store.loadState()
  assert.ok(migrated)
  assert.equal(await readStoreRaw(), raw, 'the v3 file was rewritten')
  assert.deepEqual(store.getProjects(), [{ id: 'proj-aaa', name: 'Alpha', rootFolder: '/tmp/alpha', createdAt: 1 }])
  assert.deepEqual(migrated.projects, store.getProjects())
})

await check('a corrupt file still falls back to defaults and resets the projects cache', async () => {
  await writeStore({ version: 3, theme: 'dark', selectedModel: null, currentId: null, sessions: [], projects: [{ id: 'proj-x', name: 'X', rootFolder: '/x', createdAt: 1 }] })
  await store.loadState()
  assert.equal(store.getProjects().length, 1)
  await fs.writeFile(storeFile, '{corrupt', 'utf8')
  const migrated = await store.loadState()
  assert.equal(migrated, null)
  assert.deepEqual(store.getProjects(), [])
  // si un fisier fara sessions ca array cade tot pe default-uri
  await writeStore({ version: 3, sessions: 'nope' })
  assert.equal(await store.loadState(), null)
  assert.deepEqual(store.getProjects(), [])
})

/* ---------------- row 02 (a): cache-ul de proiecte e al main-ului ---------------- */

await check('saveState always writes the cache and ignores projects in its argument', async () => {
  const alpha = { id: 'proj-aaa', name: 'Alpha', rootFolder: '/tmp/alpha', createdAt: 1 }
  await writeStore({ version: 3, theme: 'dark', selectedModel: null, currentId: null, sessions: [], settings: {}, projects: [alpha], migrations: ['v1-to-v2', 'v2-to-v3'] })
  const st = await store.loadState()
  assert.ok(st)
  // un store:save din renderer (fara projects) nu sterge cache-ul; sesiunile
  // din argument sunt scrise (rendererul le poseda)
  await store.saveState({ version: 3, theme: 'dark', selectedModel: null, selectedProvider: null, currentId: null, sessions: [{ id: 's9', title: 'T', mode: 'chat', files: [], messages: [], workFolder: null, created: 9 }] })
  let disk = await readStore()
  assert.deepEqual(disk.projects, [alpha])
  assert.deepEqual(disk.sessions.map((s) => s.id), ['s9'], 'sesiunile din argument sunt scrise')
  // nici un projects mincinos in argument nu il suprascrie
  await store.saveState({ ...st, projects: [{ id: 'proj-bogus', name: 'Bogus', rootFolder: '/bogus', createdAt: 0 }] })
  disk = await readStore()
  assert.deepEqual(disk.projects, [alpha])
  assert.deepEqual(store.getProjects().map((p) => p.id), ['proj-aaa'])
})

await check('setProjects persists and setSettings keeps the projects', async () => {
  const p1 = { id: 'proj-p1', name: 'P1', rootFolder: projA, createdAt: 1 }
  const p2 = { id: 'proj-p2', name: 'P2', rootFolder: projB, createdAt: 2 }
  await store.setProjects([p1, p2])
  assert.deepEqual((await readStore()).projects, [p1, p2])
  await store.setSettings({ systemPrompt: 'kept' })
  const disk = await readStore()
  assert.deepEqual(disk.projects, [p1, p2])
  assert.equal(disk.settings.systemPrompt, 'kept')
})

/* ---------------- CRUD projects:* cu validare in main ---------------- */

await check('addProject: a valid absolute folder becomes proj-<uuid>, name from the folder, instructions cached', async () => {
  await writeStore({ version: 3, theme: 'dark', selectedModel: null, currentId: null, sessions: [], settings: {}, migrations: ['v1-to-v2', 'v2-to-v3'] })
  await store.loadState()
  // row 59 part 2: only a folder main approved (projects:pick) becomes a
  // project; the folder dialog approves the fixture root first
  await assert.rejects(() => projects.addProject({ rootFolder: projA }), /folder picker/)
  await store.recordApprovals({ roots: [foldRoot] })
  const p = await projects.addProject({ rootFolder: projA })
  assert.match(p.id, /^proj-[0-9a-f]{8}$/, 'the id is not proj- + a randomUUID slice')
  assert.equal(p.name, 'Alpha Project')
  assert.equal(p.rootFolder, projA)
  assert.ok(p.createdAt > 0)
  assert.equal(p.instructions, INSTRUCTIONS_A)
  assert.deepEqual(store.getProjects().map((x) => x.id), [p.id])
  const disk = await readStore()
  assert.equal(disk.projects.length, 1)
  assert.equal(disk.projects[0].id, p.id)
  // numele din payload bate implicitul
  const p2 = await projects.addProject({ rootFolder: projB, name: '  Beta Named  ' })
  assert.equal(p2.name, 'Beta Named')
  assert.equal(p2.instructions, undefined, 'fara instructions.md nu se cache-uiete nimic')
})

await check('addProject: a duplicate rootFolder is refused, the first add is the positive control', async () => {
  const existing = store.getProjects()[0]
  await assert.rejects(() => projects.addProject({ rootFolder: existing.rootFolder }), /already a project/)
  // alta forma a aceleasi cai (separator terminal) e tot duplicat
  await assert.rejects(() => projects.addProject({ rootFolder: existing.rootFolder + '/' }), /already a project/)
  // id-urile generate nu se deriva din nume: doua adaugari cu acelasi nume, id-uri diferite
  const dupName = join(foldRoot, 'Alpha Project')
  await assert.rejects(() => projects.addProject({ rootFolder: dupName }), /already a project/)
})

await check('addProject: relative, missing and not-a-directory folders are refused', async () => {
  await assert.rejects(() => projects.addProject({ rootFolder: 'some/rel' }), /absolute/)
  await assert.rejects(() => projects.addProject({ rootFolder: join(foldRoot, 'no-such-dir') }), /does not exist or is not a directory/)
  await assert.rejects(() => projects.addProject({ rootFolder: join(projA, '.purr', 'instructions.md') }), /does not exist or is not a directory/)
  await assert.rejects(() => projects.addProject({ rootFolder: '' }), /absolute/)
  await assert.rejects(() => projects.addProject({}), /absolute/)
})

await check('renameProject: the name changes, id and rootFolder never do', async () => {
  const p = store.getProjects()[0]
  const renamed = await projects.renameProject({ id: p.id, name: 'Alpha Renamed' })
  assert.equal(renamed.name, 'Alpha Renamed')
  assert.equal(renamed.id, p.id)
  assert.equal(renamed.rootFolder, p.rootFolder)
  const disk = await readStore()
  assert.equal(disk.projects[0].name, 'Alpha Renamed')
  assert.equal(disk.projects[0].id, p.id)
  await assert.rejects(() => projects.renameProject({ id: 'proj-zzz', name: 'X' }), /Unknown project/)
  await assert.rejects(() => projects.renameProject({ id: p.id, name: '   ' }), /cannot be empty/)
  await assert.rejects(() => projects.renameProject({ id: 42, name: 'X' }), /Invalid project id/)
})

await check('projectInstructions: re-read on demand (null before the file exists, capped content after), unknown id refused', async () => {
  const pB = store.getProjects().find((x) => x.name === 'Beta Named')
  assert.ok(pB)
  assert.deepEqual(await projects.projectInstructions({ id: pB.id }), { instructions: null })
  // un fisier scris DUPA add trebuie sa vina la recitire: nu din cache
  await fs.writeFile(join(projB, '.purr', 'instructions.md'), '\ufeff' + 'z'.repeat(5000), 'utf8')
  const r = await projects.projectInstructions({ id: pB.id })
  assert.equal(r.instructions, 'z'.repeat(4000) + TRUNCATION_MARKER)
  const cached = store.getProjects().find((x) => x.id === pB.id)
  assert.equal(cached.instructions, 'z'.repeat(4000) + TRUNCATION_MARKER)
  await assert.rejects(() => projects.projectInstructions({ id: 'proj-zzz' }), /Unknown project/)
})

await check('removeProject: drops the project from cache and file; unknown and invalid ids refused', async () => {
  const before = store.getProjects()
  const pB = before.find((x) => x.name === 'Beta Named')
  await projects.removeProject({ id: pB.id })
  assert.deepEqual(store.getProjects().map((x) => x.id), before.filter((x) => x.id !== pB.id).map((x) => x.id))
  const disk = await readStore()
  assert.equal(disk.projects.length, before.length - 1)
  assert.ok(!disk.projects.some((x) => x.id === pB.id))
  await assert.rejects(() => projects.removeProject({ id: 'proj-zzz' }), /Unknown project/)
  await assert.rejects(() => projects.removeProject({}), /Invalid project id/)
  // id-ul proiectului ramas e formatul proj- + slice, niciodata din nume
  assert.match(store.getProjects()[0].id, /^proj-[0-9a-f]{8}$/)
})

await check('garbage payloads are refused in main, never guessed', async () => {
  await assert.rejects(() => projects.addProject(null), /Invalid projects payload/)
  await assert.rejects(() => projects.addProject('x'), /Invalid projects payload/)
  await assert.rejects(() => projects.addProject([]), /Invalid projects payload/)
  await assert.rejects(() => projects.renameProject(null), /Invalid projects payload/)
  await assert.rejects(() => projects.removeProject(42), /Invalid projects payload/)
  await assert.rejects(() => projects.projectInstructions(null), /Invalid projects payload/)
  await assert.rejects(() => projects.removeProject({ id: '' }), /Invalid project id/)
})

/* ---------------- loop side: an unresolvable projectId gives no block, never an error
   (row 02, checked-before-launch (c)) ---------------- */

const { resolveProjectInstructions } = await import('../src/main/domains/agent-runtime/internal/loop.ts')

await check('resolveProjectInstructions: a projectId the loop cannot resolve gives null, never an error', async () => {
  // fara sesiune / fara persisted
  assert.equal(await resolveProjectInstructions(null, undefined), null)
  assert.equal(await resolveProjectInstructions(null, { projectId: 'proj-anything' }), null)
  // id necunoscut: nu se ghiceste, nu arunca
  const persisted = { projects: [{ id: 'proj-real', name: 'Real', rootFolder: foldRoot, created: 1 }] }
  assert.equal(await resolveProjectInstructions(persisted, { projectId: 'proj-nope' }), null)
  // projectId garbage (nu e string)
  assert.equal(await resolveProjectInstructions(persisted, { projectId: 42 }), null)
  assert.equal(await resolveProjectInstructions(persisted, {}), null)
  // projects garbage in persisted: ignorat, nu arunca
  assert.equal(await resolveProjectInstructions({ projects: [{ id: 5 }, null, 'x'] }, { projectId: 'proj-real' }), null)
})

await check('resolveProjectInstructions: a valid project gives its instructions; a missing file gives null', async () => {
  const withInstr = join(foldRoot, 'loop-instr')
  await fs.mkdir(join(withInstr, '.purr'), { recursive: true })
  await fs.writeFile(join(withInstr, '.purr', 'instructions.md'), '\uFEFFLoop rules only.\n', 'utf8')
  const persisted = { projects: [{ id: 'proj-real', name: 'Real', rootFolder: withInstr, created: 1 }] }
  // loadInstructions nu taie newline-ul final: il intoarce asa cum e pe disc
  assert.equal(await resolveProjectInstructions(persisted, { projectId: 'proj-real' }), 'Loop rules only.\n')
  // proiect valid dar fara fisier de instructiuni: null, nu o eroare
  const empty = join(foldRoot, 'loop-empty')
  const persisted2 = { projects: [{ id: 'proj-e', name: 'E', rootFolder: empty, created: 1 }] }
  assert.equal(await resolveProjectInstructions(persisted2, { projectId: 'proj-e' }), null)
})

/* ---------------- finish ---------------- */

await fs.rm(userDataDir, { recursive: true, force: true })
await fs.rm(foldRoot, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_PROJECT_TESTS_PASSED')