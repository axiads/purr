#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Unit testele memoriei (row 88, memory v2): migrarea v1->v2, bugetele pe
 * tinta/scope, parseOps grounded add-only, formatMemoryBlocks, snapshot-ul
 * inghetat pe sesiune si search_sessions (verificarile 1-6 din planul §8),
 * plus regulile de scope ale tool-urilor remember_fact/forget_fact/list_facts
 * prin executeTool.
 *
 * memory.ts e liber de electron deci nu are nevoie de stub; tools.ts il trage
 * pe files.ts, care importa electron la nivel de modul, asa ca 'electron' e
 * mapat pe un stub (pattern-ul din test-projects.mjs). Fiecare verificare are
 * un positive control unde un pass vidar ar fi posibil.
 *
 * Zero dependinte externe. Rulare: node scripts/test-memory.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs } from 'node:fs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

/* stub electron: doar pentru importul din tools.ts -> files.ts (dialog /
   BrowserWindow la nivel de modul); testele nu le cheama pe ele. */
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => '/tmp/purr-stub-userdata' }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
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
          /* lasă eroarea originală să propagate */
        }
      }
      throw e
    }
  },
})

const memory = await import('../src/main/domains/memory/internal/memory.ts')
const shared = await import('../src/shared/memory.ts')
const { executeTool } = await import('../src/main/domains/agent-runtime/internal/tools.ts')
const { runSessionSearch } = await import('../src/main/domains/agent-runtime/internal/tools/searchSessions.ts')
const snapshot = await import('../src/main/domains/agent-runtime/internal/memorySnapshot.ts')
// row 42 parts 18-19: the plain-chat intent detection and the prompt builders
const intent = await import('../src/shared/memoryIntent.ts')
const prompts = await import('../src/main/domains/agent-runtime/internal/prompts.ts')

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

/** Un director temp proaspăt pentru memory.json: izolează fiecare grupă de verificări. */
async function freshDir() {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-memory-'))
  memory.initMemoryDir(dir)
  return dir
}

const fact = (id, text, scope, target = 'notes', source = 'explicit', updatedAt = 1) =>
  ({ id, fact: text, scope, target, source, updatedAt })

/* ---------------- M1: addFact + listFacts round-trip (version 2, target) ---------------- */

await check('M1: addFact + listFacts round-trip, shape { id, fact, scope, target, source, updatedAt }, file version 2', async () => {
  const dir = await freshDir()
  const res = await memory.addFact('The user prefers terse answers', 'user', 'global', 'explicit')
  assert.equal(res.status, 'added', `status was ${res.status}`)
  const added = res.fact
  assert.ok(added, 'addFact returned no entry on a fresh fact')
  assert.match(added.id, /^mem-[0-9a-f]{8}$/, `id shape wrong: ${added.id}`)
  assert.equal(added.fact, 'The user prefers terse answers')
  assert.equal(added.scope, 'global')
  assert.equal(added.target, 'user')
  assert.equal(added.source, 'explicit')
  assert.equal(typeof added.updatedAt, 'number')
  const list = await memory.listFacts()
  assert.equal(list.length, 1)
  assert.equal(list[0].id, added.id)
  // pe disc: version 2 + facts, parsabil
  const disk = JSON.parse(await fs.readFile(join(dir, 'memory.json'), 'utf8'))
  assert.equal(disk.version, 2)
  assert.equal(disk.facts.length, 1)
  assert.equal(disk.facts[0].target, 'user')
})

/* ---------------- M2: dedupe per (target, scope) ---------------- */

await check('M2: dedupe - aceeasi fact normalizata, acelasi target+scope = ONE intrare refresh-uiata', async () => {
  await freshDir()
  const a = await memory.addFact('User likes coffee', 'notes', 'global', 'explicit')
  assert.equal(a.status, 'added')
  const dup = await memory.addFact('user   likes COFFEE ', 'notes', 'global', 'explicit')
  assert.equal(dup.status, 'duplicate', 'a duplicate refresh must report duplicate')
  assert.equal(dup.fact.id, a.fact.id, 'the refresh replaced the entry instead of keeping the same one')
  const list = await memory.listFacts()
  assert.equal(list.length, 1, 'the duplicate created a second entry')
  assert.equal(list[0].fact, 'user   likes COFFEE', 'the refreshed entry kept the old text')
  // positive control: alt target, acelasi text+scope = intrare separata
  const otherTarget = await memory.addFact('User likes coffee', 'user', 'global', 'explicit')
  assert.equal(otherTarget.status, 'added')
  // positive control: alt scope, acelasi text+target = intrare separata
  const proj = await memory.addFact('User likes coffee', 'notes', 'proj-x', 'explicit')
  assert.equal(proj.status, 'added')
  assert.equal((await memory.listFacts()).length, 3)
  // fact goală -> ignored, nimic scris
  const empty = await memory.addFact('   ', 'notes', 'global', 'explicit')
  assert.equal(empty.status, 'ignored')
  assert.equal((await memory.listFacts()).length, 3)
})

/* ---------------- verificarile 1: migrarea v1 -> v2 ---------------- */

await check('check 1: migrarea v1->v2 - backup byte-identical, explicit pastrat cu tinta corecta, auto eliminat, version 2', async () => {
  const dir = await freshDir()
  const v1Content = JSON.stringify({
    version: 1,
    facts: [
      { id: 'mem-exp1', fact: 'User writes in Romanian', scope: 'global', source: 'explicit', updatedAt: 100 },
      { id: 'mem-exp2', fact: 'User needs a landing page', scope: 'proj-x', source: 'explicit', updatedAt: 200 },
      { id: 'mem-auto', fact: 'auto fact gone', scope: 'global', source: 'auto', updatedAt: 300 },
    ],
  }, null, 2)
  await fs.writeFile(join(dir, 'memory.json'), v1Content, 'utf8')
  const file = await memory.loadMemory()
  // backup-ul e copiat inainte de orice si e byte-identic cu originalul
  const backup = await fs.readFile(join(dir, 'memory.v1.json'), 'utf8')
  assert.equal(backup, v1Content, 'the backup is not byte-identical to the v1 file')
  assert.equal(file.version, 2)
  const byId = Object.fromEntries(file.facts.map((f) => [f.id, f]))
  // explicit pastrat: global -> user, proiect -> notes
  assert.equal(byId['mem-exp1'].target, 'user', 'a global explicit fact must become target user')
  assert.equal(byId['mem-exp2'].target, 'notes', 'a project explicit fact must become target notes')
  // auto eliminat
  assert.ok(!byId['mem-auto'], 'an auto fact must be dropped by the migration')
  // pe disc: version 2
  const disk = JSON.parse(await fs.readFile(join(dir, 'memory.json'), 'utf8'))
  assert.equal(disk.version, 2)
  // a doua incarcare nu migreaza din nou si nu suprascrie backup-ul
  const file2 = await memory.loadMemory()
  assert.equal(file2.version, 2)
  const backup2 = await fs.readFile(join(dir, 'memory.v1.json'), 'utf8')
  assert.equal(backup2, v1Content, 'the second load overwrote the backup')
  // positive control: un fisier v1 curat migreaza (migrarea e reala, nu un no-op)
  const dir2 = await freshDir()
  await fs.writeFile(join(dir2, 'memory.json'), JSON.stringify({ version: 1, facts: [{ id: 'mem-k', fact: 'kept', scope: 'global', source: 'explicit', updatedAt: 1 }] }), 'utf8')
  const migrated = await memory.loadMemory()
  assert.equal(migrated.facts.length, 1)
  assert.equal(migrated.facts[0].target, 'user')
})

await check('row 88 review: a failed backup leaves the v1 file as it is (no fact lost without its copy); a retry migrates', async () => {
  const dir = await freshDir()
  const v1Content = JSON.stringify({ version: 1, facts: [
    { id: 'mem-e', fact: 'kept explicit', scope: 'global', source: 'explicit', updatedAt: 1 },
    { id: 'mem-a', fact: 'auto only in the backup', scope: 'global', source: 'auto', updatedAt: 2 },
  ] })
  await fs.writeFile(join(dir, 'memory.json'), v1Content, 'utf8')
  // a directory where the backup should go: the backup write fails
  await fs.mkdir(join(dir, 'memory.v1.json'))
  const file = await memory.loadMemory()
  assert.deepEqual(file.facts.map((f) => f.id), ['mem-e'], 'the session still gets the migrated facts')
  assert.equal(await fs.readFile(join(dir, 'memory.json'), 'utf8'), v1Content, 'memory.json was rewritten without a backup')
  // a write that follows the failed migration is held too: it must not drop
  // the auto facts without their copy (the memory v2 design sec 1)
  await assert.rejects(() => memory.addFact('new fact while blocked', 'notes', 'global', 'explicit'),
    'addFact wrote version 2 while the v1 backup was not on disk')
  await assert.rejects(() => memory.updateFact('mem-e', 'changed while blocked'),
    'updateFact wrote version 2 while the v1 backup was not on disk')
  await assert.rejects(() => memory.removeFact('mem-e'),
    'removeFact wrote version 2 while the v1 backup was not on disk')
  assert.equal(await fs.readFile(join(dir, 'memory.json'), 'utf8'), v1Content, 'a write rewrote memory.json without a backup')
  // positive control: once the backup can be written, the next load migrates
  await fs.rmdir(join(dir, 'memory.v1.json'))
  await memory.loadMemory()
  assert.equal(await fs.readFile(join(dir, 'memory.v1.json'), 'utf8'), v1Content)
  assert.equal(JSON.parse(await fs.readFile(join(dir, 'memory.json'), 'utf8')).version, 2)
  // and a fact added after the migration landed writes normally
  assert.equal((await memory.addFact('after the migration landed', 'notes', 'global', 'explicit')).status, 'added')
})

await check('row 88 review: concurrent loads share one migration; a fact added meanwhile survives', async () => {
  const dir = await freshDir()
  await fs.writeFile(join(dir, 'memory.json'), JSON.stringify({ version: 1, facts: [
    { id: 'mem-e', fact: 'kept explicit', scope: 'global', source: 'explicit', updatedAt: 1 },
  ] }), 'utf8')
  const [, , added] = await Promise.all([
    memory.loadMemory(),
    memory.loadMemory(),
    memory.addFact('added during the migration', 'notes', 'global', 'explicit'),
    memory.loadMemory(),
  ])
  assert.equal(added.status, 'added')
  const disk = JSON.parse(await fs.readFile(join(dir, 'memory.json'), 'utf8'))
  assert.equal(disk.version, 2)
  assert.deepEqual(disk.facts.map((f) => f.fact).sort(), ['added during the migration', 'kept explicit'])
})

/* ---------------- verificarile 2: bugetele ---------------- */

await check('check 2: bugetele - addFact refuza peste 1000/1500 pentru tinta+scope potrivita, alt store accepta, fara evictare', async () => {
  await freshDir()
  // user (global) are buget 1000; 3 facte de 300 = 900 intra, a 4a (1200) e refuzata
  assert.equal((await memory.addFact('a'.repeat(300), 'user', 'global', 'explicit')).status, 'added')
  assert.equal((await memory.addFact('b'.repeat(300), 'user', 'global', 'explicit')).status, 'added')
  assert.equal((await memory.addFact('c'.repeat(300), 'user', 'global', 'explicit')).status, 'added')
  const refused = await memory.addFact('d'.repeat(300), 'user', 'global', 'explicit')
  assert.equal(refused.status, 'refused')
  assert.equal(refused.refusal.target, 'user')
  assert.equal(refused.refusal.scope, 'global')
  assert.equal(refused.refusal.used, 900)
  assert.equal(refused.refusal.budget, 1000)
  assert.equal(refused.refusal.entries.length, 3, 'the refusal must carry the store entries')
  // fara evictare: cele 3 facte sunt inca acolo
  const userFacts = (await memory.listFacts('global')).filter((f) => f.target === 'user')
  assert.equal(userFacts.length, 3, 'a refused add must not evict anything')
  // positive control: un alt store (notes global) accepta in continuare
  assert.equal((await memory.addFact('a note', 'notes', 'global', 'explicit')).status, 'added')
  // un store notes de proiect are propriul buget 1500; textele de umplere sunt
  // distincte (aceleasi text s-ar dedupe-a intr-o singura intrare)
  for (let i = 0; i < 5; i++) assert.equal((await memory.addFact(`${i}${'n'.repeat(299)}`, 'notes', 'proj-b', 'explicit')).status, 'added')
  assert.equal((await memory.addFact('o'.repeat(300), 'notes', 'proj-b', 'explicit')).status, 'refused') // 1500+300 > 1500
})

/* 2026-12-18: a patra problema din lista proprietarului - modificarea unui fapt
   existent (updateFact sau un duplicate refresh) nu verifica bugetul: un text
   mai lung putea trece store-ul peste limita. Codul vechi pica assert-urile
   de mai jos (editea peste buget fără nicio refuzare). */
await check('check 2b: bugetul leaga si modificarea - un duplicate sau un edit mai lung care creste store-ul peste buget e refuzat, textul vechi ramane', async () => {
  await freshDir()
  // notes/proj-x: buget 1500; umplut la 1460 (4x300 + 250 + 10), texte distincte
  for (let i = 0; i < 4; i++) await memory.addFact(`${i}${'f'.repeat(299)}`, 'notes', 'proj-x', 'explicit')
  const e = await memory.addFact('e'.repeat(250), 'notes', 'proj-x', 'explicit')
  await memory.addFact('g'.repeat(10), 'notes', 'proj-x', 'explicit')
  // (1) un edit mai lung care ar da 1510 > 1500: refuzat, textul vechi ramane
  const r1 = await memory.updateFact(e.fact.id, 'z'.repeat(300))
  assert.equal(r1.status, 'refused')
  assert.equal(r1.refusal.used, 1460)
  assert.equal(r1.refusal.budget, 1500)
  assert.equal(r1.refusal.entries.length, 6)
  assert.equal((await memory.listFacts('proj-x')).find((f) => f.id === e.fact.id).fact, 'e'.repeat(250), 'a refused edit must not change the text')
  // (2) un edit care incapte (mai scurt): actualizat
  assert.equal((await memory.updateFact(e.fact.id, 'e'.repeat(200))).status, 'updated')
  // (3) duplicate cu text brut mai lung (spatii in plus, aceeasi cheie
  //     normalizata) care ar creste store-ul peste buget: refuzat
  await freshDir()
  const d = await memory.addFact(`a`.repeat(50) + '   ' + `b`.repeat(50), 'notes', 'proj-y', 'explicit')
  for (let i = 0; i < 4; i++) await memory.addFact(`${i}${'f'.repeat(299)}`, 'notes', 'proj-y', 'explicit')
  await memory.addFact('c'.repeat(10), 'notes', 'proj-y', 'explicit')
  // used = 103 + 1200 + 10 = 1313; duplicate-ul de 300 ar da 1510 > 1500
  const dupLong = `a`.repeat(50) + ' '.repeat(200) + `b`.repeat(50)
  const r3 = await memory.addFact(dupLong, 'notes', 'proj-y', 'explicit')
  assert.equal(r3.status, 'refused', `status was ${r3.status}`)
  assert.equal(r3.refusal.used, 1313)
  assert.ok((await memory.listFacts('proj-y')).find((f) => f.id === d.fact.id).fact.includes('   '), 'the old text must stay')
  // (4) duplicate cu text brut mai scurt: refresh ca inainte
  const dupShort = `a`.repeat(50) + ' ' + `b`.repeat(50)
  const r4 = await memory.addFact(dupShort, 'notes', 'proj-y', 'explicit')
  assert.equal(r4.status, 'duplicate', `status was ${r4.status}`)
  assert.equal(r4.fact.fact, dupShort)
  // (5) store peste buget (stare de migrare): un edit care il MICSOREAZA e
  //     permis, unul care il CRESTE e refuzat
  const dir5 = await freshDir()
  const overFacts = []
  for (let i = 0; i < 6; i++) overFacts.push(fact(`mem-over${i}`, `${i}${'o'.repeat(299)}`, 'proj-z'))
  await fs.writeFile(join(dir5, 'memory.json'), JSON.stringify({ version: 2, facts: overFacts }), 'utf8')
  // used 1800 > 1500; 300 -> 100 da 1600, mai mic decat 1800: allowed
  assert.equal((await memory.updateFact('mem-over0', 's'.repeat(100))).status, 'updated')
  // 100 -> 200 ar creste store-ul (1700 > 1600): refuzat
  const r6 = await memory.updateFact('mem-over0', 't'.repeat(200))
  assert.equal(r6.status, 'refused')
  assert.equal(r6.refusal.used, 1600)
  assert.equal((await memory.listFacts('proj-z')).find((f) => f.id === 'mem-over0').fact, 's'.repeat(100))
})

await check('check 2: o scriere user intr-o sesiune de proiect ajunge in global', async () => {
  await freshDir()
  const res = await memory.addFact('who the user is', 'user', 'proj-x', 'explicit')
  assert.equal(res.status, 'added')
  assert.equal(res.fact.scope, 'global', 'a user write must land in global, not the project')
  assert.equal(res.fact.target, 'user')
  // vizibila din sesiunea de proiect (global e inclus), dar cu scope global
  const stored = (await memory.listFacts('proj-x')).find((f) => f.fact === 'who the user is')
  assert.ok(stored, 'the user fact must be visible from the project session')
  assert.equal(stored.scope, 'global', 'a user write must be stored in global, not the project scope')
})

/* ---------------- M4: separarea scope-urilor ---------------- */

await check('M4: listFacts(projectId) = global + proiectul; listFacts(global) = doar global', async () => {
  await freshDir()
  await memory.addFact('global fact', 'user', 'global', 'explicit')
  await memory.addFact('project fact one', 'notes', 'proj-abc', 'explicit')
  await memory.addFact('other project fact', 'notes', 'proj-def', 'explicit')
  assert.equal((await memory.listFacts()).length, 3)
  assert.equal((await memory.listFacts(null)).length, 3, 'null scope must list everything')
  const g = await memory.listFacts('global')
  assert.deepEqual(g.map((f) => f.fact), ['global fact'])
  const p = await memory.listFacts('proj-abc')
  assert.deepEqual(new Set(p.map((f) => f.fact)), new Set(['global fact', 'project fact one']))
  assert.ok(!p.some((f) => f.fact === 'other project fact'), 'another project leaked into the list')
})

/* ---------------- M5: removeFact dupa id ---------------- */

await check('M5: removeFact sterge exact intrarea; id necunoscut -> false', async () => {
  await freshDir()
  const a = await memory.addFact('to remove', 'notes', 'global', 'explicit')
  const b = await memory.addFact('to keep', 'notes', 'global', 'explicit')
  assert.equal(await memory.removeFact(a.fact.id), true)
  const list = await memory.listFacts()
  assert.equal(list.length, 1)
  assert.equal(list[0].id, b.fact.id)
  assert.equal(await memory.removeFact('mem-unknown1'), false, 'an unknown id must return false')
  assert.equal((await memory.listFacts()).length, 1, 'the failed remove changed the file')
  assert.equal(await memory.removeFact(''), false)
  assert.equal(await memory.removeFact(undefined), false)
})

/* ---------------- M6: fisier corupt / lipsa / versiune necunoscuta ---------------- */

await check('M6: memory.json corupt sau lipsa incarca gol, niciodata nu arunca; versiune necunoscuta = gol', async () => {
  const dir = await freshDir()
  await memory.addFact('x', 'notes', 'global', 'explicit')
  const entries = await fs.readdir(dir)
  assert.deepEqual(entries, ['memory.json'], `stray temp file(s): ${entries.join(', ')}`)
  JSON.parse(await fs.readFile(join(dir, 'memory.json'), 'utf8'))
  // fisier corupt: gol, fara exceptie
  await fs.writeFile(join(dir, 'memory.json'), '{not json at all', 'utf8')
  const corrupt = await memory.loadMemory()
  assert.deepEqual(corrupt.facts, [])
  // fisier lipsa: tot gol
  await fs.rm(join(dir, 'memory.json'))
  const missing = await memory.loadMemory()
  assert.deepEqual(missing.facts, [])
  // fara version sau cu version necunoscut: cazul memory-gol
  await fs.writeFile(join(dir, 'memory.json'), JSON.stringify({ facts: [{ id: 'mem-x', fact: 'ok', scope: 'global', source: 'explicit', updatedAt: 1 }] }), 'utf8')
  assert.deepEqual((await memory.loadMemory()).facts, [], 'a file with no version must be empty')
  await fs.writeFile(join(dir, 'memory.json'), JSON.stringify({ version: 99, facts: [{ id: 'mem-x', fact: 'ok', scope: 'global', source: 'explicit', updatedAt: 1 }] }), 'utf8')
  assert.deepEqual((await memory.loadMemory()).facts, [], 'a file with an unknown version must be empty')
  // version 2 cu junk: doar intrarile bine formate supravietuiesc
  await fs.writeFile(join(dir, 'memory.json'), JSON.stringify({
    version: 2,
    facts: [
      { id: 'mem-good01', fact: 'ok', scope: 'global', target: 'notes', source: 'auto', updatedAt: 1 },
      { bad: true },
      { id: '', fact: 'no id', scope: 'global', target: 'notes', source: 'explicit', updatedAt: 1 },
      { id: 'mem-noscope', fact: 'no scope', scope: '', target: 'notes', source: 'explicit', updatedAt: 1 },
    ],
  }), 'utf8')
  const kept = await memory.loadMemory()
  assert.equal(kept.facts.length, 1)
  assert.equal(kept.facts[0].id, 'mem-good01')
  // positive control: addFact pe un fisier corupt functioneaza dupa reset
  await fs.writeFile(join(dir, 'memory.json'), '{oops', 'utf8')
  const added = await memory.addFact('after corrupt', 'notes', 'global', 'explicit')
  assert.equal(added.status, 'added')
  assert.equal((await memory.listFacts()).length, 1)
})

/* ---------------- factsForScope + constantele ---------------- */

await check('row 88: factsForScope da global + proiectul, nesetat de buget (blocarea o face formatMemoryBlocks)', async () => {
  await freshDir()
  await memory.addFact('global fact', 'user', 'global', 'explicit')
  await memory.addFact('project fact', 'notes', 'proj-a', 'explicit')
  await memory.loadMemory()
  const scoped = memory.factsForScope('proj-a')
  assert.ok(scoped.some((f) => f.fact === 'global fact'))
  assert.ok(scoped.some((f) => f.fact === 'project fact'))
  const g = memory.factsForScope('global')
  assert.ok(g.some((f) => f.fact === 'global fact'))
  assert.ok(!g.some((f) => f.fact === 'project fact'), 'factsForScope(global) leaked a project fact')
  // cache-ul rece (fara loadMemory) da gol
  memory.initMemoryDir(await fs.mkdtemp(join(tmpdir(), 'purr-memory-cold-')))
  assert.deepEqual(memory.factsForScope('global'), [])
})

await check('row 88: constantele - EXTRACT_PROMPT grounded, EXTRACT_MAX_OPS 3, bugetele; simbolele vechi au disparut', () => {
  assert.equal(memory.EXTRACT_MAX_TOKENS, 256)
  assert.equal(memory.EXTRACT_MIN_NEW_MESSAGES, 4)
  assert.equal(memory.EXTRACT_THROTTLE_MS, 60_000)
  assert.equal(memory.EXTRACT_MAX_OPS, 3)
  assert.equal(memory.MEMORY_FACT_MAX_CHARS, 300)
  assert.equal(shared.MEMORY_MAX_ENTRIES, 200)
  assert.equal(shared.MEMORY_BUDGETS.user, 1000)
  assert.equal(shared.MEMORY_BUDGETS.notes, 1500)
  // EXTRACT_PROMPT: adaugare grounded, nu operatiuni vechi
  assert.ok(memory.EXTRACT_PROMPT.includes('JSON array'))
  assert.ok(memory.EXTRACT_PROMPT.includes('At most 3 items'))
  assert.ok(!memory.EXTRACT_PROMPT.includes('At most 5 operations'))
  // pragul + throttle-ul pure (neschimbate)
  assert.equal(memory.meetsExtractThreshold(0, 4), true)
  assert.equal(memory.meetsExtractThreshold(0, 3), false)
  assert.equal(memory.extractThrottleAllows(undefined, 12345), true)
  assert.equal(memory.extractThrottleAllows(1000, 60999), false)
  assert.equal(memory.normalizeFactKey('  User   Likes COFFEE '), 'user likes coffee')
  // addFact taie la 300 de caractere
  const long = 'y'.repeat(400)
  return freshDir().then(async () => {
    const added = await memory.addFact(long, 'notes', 'global', 'explicit')
    assert.equal(added.fact.fact.length, 300)
    // simbolele vechi au disparut
    assert.equal(memory.MAX_MEMORY_FACTS, undefined)
    assert.equal(memory.evictOverCap, undefined)
    assert.equal(memory.curatorEditableIds, undefined)
    assert.equal(memory.factsForContext, undefined)
  })
})

/* ---------------- formatMemoryBlock (Current memory pentru background) ---------------- */

await check('row 88: formatMemoryBlock listeaza id<TAB>fact (fara marcaj [user]), cu plafon; memory gol = (none)', () => {
  const facts = [fact('mem-1', 'a fact', 'global', 'notes', 'explicit', 1), fact('mem-2', 'b'.repeat(300), 'global', 'notes', 'auto', 2)]
  const block = memory.formatMemoryBlock(facts)
  assert.ok(block.startsWith('Current memory'))
  // background-ul e add-only: nu mai exista marcajul [user]
  assert.ok(block.includes('mem-1\ta fact'), block)
  assert.ok(block.includes(`mem-2\t${'b'.repeat(300)}`), block)
  assert.ok(!block.includes('[user]'), 'the [user] marker is gone with the curator ops')
  assert.equal(memory.formatMemoryBlock([]), 'Current memory (id<TAB>fact): (none)')
  // un memory plin ramane in plafon
  const many = Array.from({ length: 40 }, (_, i) => fact(`mem-${i}`, 'x'.repeat(300), 'global', 'notes', 'auto', i))
  const capped = memory.formatMemoryBlock(many)
  assert.ok(capped.length <= memory.MEMORY_BLOCK_MAX_CHARS + 40, `block is ${capped.length} chars`)
  assert.ok(capped.split('\n').length < 41, 'the cap did not bite (positive control)')
})

/* ---------------- applyOps: add-only, bugetul plin = nimic scris ---------------- */

await check('row 88: applyOps adauga grounded - user in global, notes in scope-ul sesiunii; bugetul plin scrie nimic', async () => {
  await freshDir()
  const applied = await memory.applyOps([
    { target: 'notes', fact: 'brand new note' },
    { target: 'user', fact: 'who the user is' },
  ], 'proj-x')
  assert.equal(applied, 2)
  assert.ok((await memory.listFacts('global')).some((f) => f.fact === 'who the user is' && f.target === 'user'))
  assert.ok((await memory.listFacts('proj-x')).some((f) => f.fact === 'brand new note' && f.target === 'notes'))
  // bugetul plin: nimic scris, silentios (countul exclude refuzatele)
  await freshDir()
  for (let i = 0; i < 5; i++) await memory.addFact(`${i}${'z'.repeat(299)}`, 'notes', 'global', 'auto') // 1500 = full
  const landed = await memory.applyOps([{ target: 'notes', fact: 'one more note' }], 'global')
  assert.equal(landed, 0, 'a full budget must write nothing and count nothing')
  assert.equal((await memory.listFacts('global')).length, 5)
})

/* ---------------- tool-urile de memorie prin executeTool ---------------- */

await check('row 88: remember_fact - target obligatoriu, user in global, scope notes-only', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  const projCtx = { workFolder: null, attachedFiles: [], projectId: 'proj-tool' }
  // target lipsa pentru o fact noua -> eroare
  let r = await executeTool({ id: 'x1', name: 'remember_fact', args: { fact: 'no target' } }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('target'), r.observation)
  // target user -> global (chiar si cu sesiune de proiect)
  r = await executeTool({ id: 'x2', name: 'remember_fact', args: { fact: 'user fact', target: 'user' } }, projCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok((await memory.listFacts('global')).some((f) => f.fact === 'user fact' && f.target === 'user'))
  // target notes + scope project (fara proiect de sesiune -> eroare)
  r = await executeTool({ id: 'x3', name: 'remember_fact', args: { fact: 'nope', target: 'notes', scope: 'project' } }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('needs a session project'), r.observation)
  // target notes + scope omis cu proiect -> scope-ul proiectului
  r = await executeTool({ id: 'x4', name: 'remember_fact', args: { fact: 'note fact', target: 'notes' } }, projCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok((await memory.listFacts('proj-tool')).some((f) => f.fact === 'note fact' && f.target === 'notes'))
  // target invalid -> eroare
  r = await executeTool({ id: 'x5', name: 'remember_fact', args: { fact: 'x', target: 'other' } }, baseCtx)
  assert.equal(r.ok, false)
  // fact lipsa -> eroare
  r = await executeTool({ id: 'x6', name: 'remember_fact', args: { fact: '   ', target: 'user' } }, baseCtx)
  assert.equal(r.ok, false)
  // duplicat -> ok, intrarea existenta se refresh-uieste
  r = await executeTool({ id: 'x7', name: 'remember_fact', args: { fact: 'USER FACT', target: 'user' } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('Already remembered'), r.observation)
})

await check('row 88: remember_fact - refuzul de buget e o observatie de eroare cu intrarile stocului', async () => {
  await freshDir()
  const projCtx = { workFolder: null, attachedFiles: [], projectId: 'proj-budget', sessionId: 'sess-budget' }
  // umple notes/proj-budget la 1400 caractere (texte distincte, altfel s-ar dedupe)
  for (let i = 0; i < 4; i++) await memory.addFact(`${i}${'q'.repeat(299)}`, 'notes', 'proj-budget', 'explicit')
  await memory.addFact(`x${'q'.repeat(199)}`, 'notes', 'proj-budget', 'explicit')
  // o fact de 200 -> 1600 > 1500 -> refuz
  const r = await executeTool({ id: 'b1', name: 'remember_fact', args: { fact: 'z'.repeat(200), target: 'notes', scope: 'project' } }, projCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.startsWith('TOOL ERROR:'), r.observation)
  assert.ok(r.observation.includes('is full'), r.observation)
  assert.ok(r.observation.includes('1400/1500 chars'), r.observation)
  assert.ok(r.observation.includes('Shorten or remove entries first'), r.observation)
  assert.ok(/mem-[0-9a-f]{8}\t/.test(r.observation), 'the refusal must list the id<TAB>fact entries')
  // nimic scris peste plafon
  assert.equal((await memory.listFacts('proj-budget')).length, 5)
})

await check('row 88: remember_fact cu id - editul peste buget e o observatie de eroare cu intrarile stocului', async () => {
  await freshDir()
  const projCtx = { workFolder: null, attachedFiles: [], projectId: 'proj-edit', sessionId: 'sess-edit' }
  // notes/proj-edit la 1460: 4x300 + 250 + 10
  for (let i = 0; i < 4; i++) await memory.addFact(`${i}${'f'.repeat(299)}`, 'notes', 'proj-edit', 'explicit')
  const e = await memory.addFact('e'.repeat(250), 'notes', 'proj-edit', 'explicit')
  await memory.addFact('g'.repeat(10), 'notes', 'proj-edit', 'explicit')
  // editul la 300 ar da 1510 > 1500 -> eroare cu umplerea + intrarile stocului
  const r = await executeTool({ id: 'e1', name: 'remember_fact', args: { id: e.fact.id, fact: 'z'.repeat(300) } }, projCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.startsWith('TOOL ERROR:'), r.observation)
  assert.ok(r.observation.includes('is full'), r.observation)
  assert.ok(r.observation.includes('1460/1500 chars'), r.observation)
  assert.ok(r.observation.includes('Shorten or remove entries first'), r.observation)
  assert.ok(/mem-[0-9a-f]{8}\t/.test(r.observation), 'the refusal must list the id<TAB>fact entries')
  // textul vechi ramane, nimic scris peste plafon
  const store = await memory.listFacts('proj-edit')
  assert.equal(store.length, 6)
  assert.equal(store.find((f) => f.id === e.fact.id).fact, 'e'.repeat(250))
  // un edit care incapte merge
  const r2 = await executeTool({ id: 'e2', name: 'remember_fact', args: { id: e.fact.id, fact: 'e'.repeat(200) } }, projCtx)
  assert.equal(r2.ok, true, r2.observation)
  assert.ok(r2.observation.includes('Updated memory fact'), r2.observation)
})

await check('row 03 (a): forget_fact - id existent, id necunoscut, orFact normalizat', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  const projCtx = { workFolder: null, attachedFiles: [], projectId: 'proj-tool' }
  await executeTool({ id: 'g1', name: 'remember_fact', args: { fact: 'global to forget', target: 'notes', scope: 'global' } }, baseCtx)
  const gfact = (await memory.listFacts('global')).find((f) => f.fact === 'global to forget')
  let r = await executeTool({ id: 'f1', name: 'forget_fact', args: { id: gfact.id } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(!(await memory.listFacts('global')).some((f) => f.id === gfact.id))
  r = await executeTool({ id: 'f2', name: 'forget_fact', args: { id: 'mem-unknown1' } }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('Unknown memory id'), r.observation)
  r = await executeTool({ id: 'f3', name: 'forget_fact', args: {} }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.startsWith('TOOL ERROR:'))
  // orFact: match normalizat printre global + proiectul sesiunii
  await executeTool({ id: 'g2', name: 'remember_fact', args: { fact: 'Mixed Case Fact', target: 'notes' } }, projCtx)
  await executeTool({ id: 'g3', name: 'remember_fact', args: { fact: 'project only fact', target: 'notes' } }, projCtx)
  r = await executeTool({ id: 'f4', name: 'forget_fact', args: { orFact: 'mixed   case FACT' } }, projCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(!(await memory.listFacts('proj-tool')).some((f) => f.fact === 'Mixed Case Fact'))
  // orFact fara nicio potrivire -> eroare
  r = await executeTool({ id: 'f7', name: 'forget_fact', args: { orFact: 'nothing like this' } }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('No memory fact matches'), r.observation)
})

await check('row 88: list_facts afiseaza id [target, scope] (sursa) fact + o linie de umplere per store', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  const projCtx = { workFolder: null, attachedFiles: [], projectId: 'proj-tool' }
  // memory gol
  let r = await executeTool({ id: 'l1', name: 'list_facts', args: {} }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('empty'), r.observation)
  await executeTool({ id: 'l2', name: 'remember_fact', args: { fact: 'listed user fact', target: 'user' } }, baseCtx)
  await executeTool({ id: 'l3', name: 'remember_fact', args: { fact: 'listed project fact', target: 'notes', scope: 'project' } }, projCtx)
  r = await executeTool({ id: 'l4', name: 'list_facts', args: {} }, projCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('[user, global]'), r.observation)
  assert.ok(r.observation.includes('[notes, project]'), r.observation)
  assert.ok(r.observation.includes('(explicit)'), r.observation)
  assert.ok(r.observation.includes('Store fills:'), r.observation)
  assert.ok(/user \(global\): \[\d+% - [\d,]+\/1,000 chars\]/.test(r.observation), r.observation)
  // factele altui proiect nu se scurg
  r = await executeTool({ id: 'l5', name: 'list_facts', args: {} }, baseCtx)
  assert.ok(!r.observation.includes('listed project fact'), 'another project fact leaked')
})

await check('2026-12-17: updateFact replaces the text in place, id/target/scope stay; unknown id or empty text -> nothing written', async () => {
  await freshDir()
  const a = await memory.addFact('old text', 'notes', 'global', 'explicit')
  const b = await memory.addFact('keep me', 'notes', 'proj-x', 'explicit')
  assert.equal((await memory.updateFact(a.fact.id, 'new text')).status, 'updated')
  const list = await memory.listFacts()
  assert.equal(list.length, 2, 'updateFact created or dropped an entry')
  const upd = list.find((f) => f.id === a.fact.id)
  assert.equal(upd.fact, 'new text')
  assert.equal(upd.scope, 'global', 'the update changed the scope')
  assert.equal(upd.target, 'notes', 'the update changed the target')
  // unknown id / empty text: nothing written, as before
  assert.equal((await memory.updateFact('mem-unknown1', 'x')).status, 'unknown-id')
  assert.equal((await memory.updateFact(a.fact.id, '   ')).status, 'unknown-id')
  assert.equal((await memory.listFacts()).length, 2, 'a refused update changed the file')
})

await check('row 88: remember_fact with an id updates in place; unknown id -> error, nothing written', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  await executeTool({ id: 'u1', name: 'remember_fact', args: { fact: 'first version', target: 'notes', scope: 'global' } }, baseCtx)
  const f = (await memory.listFacts('global')).find((x) => x.fact === 'first version')
  let r = await executeTool({ id: 'u2', name: 'remember_fact', args: { id: f.id, fact: 'second version' } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('Updated'), r.observation)
  const list = await memory.listFacts('global')
  assert.equal(list.length, 1, 'the update duplicated or dropped the entry')
  assert.equal(list[0].fact, 'second version')
  assert.equal(list[0].id, f.id, 'the update changed the id')
  // unknown id -> error, nothing written
  const before = (await memory.listFacts()).length
  r = await executeTool({ id: 'u3', name: 'remember_fact', args: { id: 'mem-unknown1', fact: 'x' } }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('Unknown memory id'), r.observation)
  assert.equal((await memory.listFacts()).length, before, 'a refused update wrote something')
})

await check('2026-12-17: anti-revival guard - a forget-marked session stops the auto extraction, remember_fact lifts it', async () => {
  const { isForgetSession, markForgetSession, clearForgetSession } = await import('../src/main/domains/agent-runtime/internal/tools/skillMemoryTools.ts')
  await freshDir()
  const ctx = { workFolder: null, attachedFiles: [], sessionId: 'sess-guard' }
  assert.equal(isForgetSession('sess-guard'), false)
  assert.equal(isForgetSession(undefined), false)
  await executeTool({ id: 'gr1', name: 'remember_fact', args: { fact: 'a fact to be forgotten', target: 'notes', scope: 'global' } }, ctx)
  const r = await executeTool({ id: 'gr2', name: 'forget_fact', args: { orFact: 'a fact to be forgotten' } }, ctx)
  assert.equal(r.ok, true, r.observation)
  assert.equal(isForgetSession('sess-guard'), true, 'the forget did not guard the session')
  await executeTool({ id: 'gr3', name: 'remember_fact', args: { fact: 'a new fact', target: 'notes', scope: 'global' } }, ctx)
  assert.equal(isForgetSession('sess-guard'), false, 'the explicit remember did not lift the guard')
  markForgetSession('sess-a')
  assert.equal(isForgetSession('sess-b'), false)
  clearForgetSession('sess-a')
  assert.equal(isForgetSession('sess-a'), false)
  const extract = await import('../src/main/domains/agent-runtime/internal/memoryExtract.ts')
  markForgetSession('sess-guard2')
  const res = await extract.extractFactsForSession('sess-guard2')
  assert.deepEqual(res, { extracted: 0 }, 'a guarded session must not extract')
  clearForgetSession('sess-guard2')
})

/* 2026-12-19: use_skill rezolva numele case-insensibil - modelul scrie ce a
   citit in prompt ('PDF-TOOLS'), numele skill-ului e mereu lowercase. */
await check('2026-12-19: use_skill accepts a skill name in any case; an unknown name stays an error', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'purr-skill-tools-'))
  try {
    const skillDir = join(dir, 'pdf-tools')
    await fs.mkdir(join(skillDir, 'references'), { recursive: true })
    await fs.writeFile(join(skillDir, 'SKILL.md'), '---\nname: pdf-tools\ndescription: demo\n---\n# Body marker XZ\n')
    await fs.writeFile(join(skillDir, 'references', 'REF.md'), 'ref text\n')
    const ctx = { workFolder: null, attachedFiles: [], skills: [{ name: 'pdf-tools', description: 'demo', scope: 'global', dir: skillDir, enabled: true }] }
    let r = await executeTool({ id: 'sk1', name: 'use_skill', args: { name: 'PDF-TOOLS' } }, ctx)
    assert.equal(r.ok, true, r.observation)
    assert.ok(r.observation.includes('Body marker XZ'), r.observation)
    assert.ok(r.observation.includes('references/REF.md'), r.observation)
    // read_skill_file through the same case-insensitive resolution
    r = await executeTool({ id: 'sk2', name: 'read_skill_file', args: { name: 'Pdf-Tools', path: 'references/REF.md' } }, ctx)
    assert.equal(r.ok, true, r.observation)
    assert.ok(r.observation.includes('ref text'), r.observation)
    // unknown and disabled names stay errors
    r = await executeTool({ id: 'sk3', name: 'use_skill', args: { name: 'nope' } }, ctx)
    assert.equal(r.ok, false)
    assert.ok(r.observation.includes('Unknown or disabled skill'), r.observation)
    const disabledCtx = { ...ctx, skills: [{ ...ctx.skills[0], enabled: false }] }
    r = await executeTool({ id: 'sk4', name: 'use_skill', args: { name: 'pdf-tools' } }, disabledCtx)
    assert.equal(r.ok, false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

/* ==== verificarile 5: snapshot-ul inghetat pe sesiune ==== */

await check('check 5: snapshot-ul - doua ruri ale aceleiasi sesiuni primesc acelasi bloc; un remove din Settings il schimba', async () => {
  await freshDir()
  snapshot.invalidateMemorySnapshots()
  const base = await memory.addFact('base fact', 'user', 'global', 'explicit')
  const blockA1 = snapshot.memorySnapshotFor('sess-snap', 'global')
  assert.ok(blockA1.includes('base fact'), blockA1)
  // un remember_fact al agentului actualizeaza fisierul, NU blocul inghetat
  await memory.addFact('agent new fact', 'notes', 'global', 'auto')
  const blockA2 = snapshot.memorySnapshotFor('sess-snap', 'global')
  assert.equal(blockA2, blockA1, 'the frozen snapshot must not change for the same session')
  assert.ok(!blockA2.includes('agent new fact'), 'the agent write must not enter the frozen block')
  // o sesiune noua vede facta noua (blocul ei se construieste proaspat)
  const blockB = snapshot.memorySnapshotFor('sess-snap-new', 'global')
  assert.ok(blockB.includes('agent new fact'), blockB)
  // un remove din Settings invalideaza snapshot-ul: la urmatorul run dispare
  assert.equal(await memory.removeFact(base.fact.id), true)
  snapshot.invalidateMemorySnapshots()
  const blockA3 = snapshot.memorySnapshotFor('sess-snap', 'global')
  assert.ok(!blockA3.includes('base fact'), 'the removed fact must stop at the next run')
  // positive control: un delete de sesiune izolateaza doar blocul acelei sesiuni
  snapshot.memorySnapshotFor('sess-drop', 'global')
  snapshot.dropMemorySnapshot('sess-drop')
  assert.ok(snapshot.memorySnapshotFor('sess-snap', 'global').length > 0)
})

/* 2026-12-18: mutarea unei sesiuni in alt proiect schimba scope-ul: blocul
   inghetat se reconstruieste la urmatorul run cu notele proiectului nou, in
   loc sa pastreze notele proiectului vechi pana la restart sau la o modificare din
   Settings. Codul vechi (cache dupa sessionId, fara scope) pica assert-ul de
   mai jos: aceeasi sesiune in alt proiect primea blocul vechi. */
await check('check 5b: snapshot-ul - mutarea sesiunii in alt proiect reconstruieste blocul cu notele proiectului nou', async () => {
  await freshDir()
  snapshot.invalidateMemorySnapshots()
  await memory.addFact('global note stays', 'notes', 'global', 'explicit')
  await memory.addFact('note for alpha', 'notes', 'proj-alpha', 'explicit')
  await memory.addFact('note for beta', 'notes', 'proj-beta', 'explicit')
  const blockAlpha = snapshot.memorySnapshotFor('sess-move', 'proj-alpha')
  assert.ok(blockAlpha.includes('note for alpha') && !blockAlpha.includes('note for beta'), blockAlpha)
  // acelasi scope: blocul ramane inghetat (prefixul de sistem identic, KV cache)
  assert.equal(snapshot.memorySnapshotFor('sess-move', 'proj-alpha'), blockAlpha, 'the same scope must keep the frozen block')
  // sesiunea se muta in alt proiect: blocul se reconstruieste cu notele noului proiect
  const blockBeta = snapshot.memorySnapshotFor('sess-move', 'proj-beta')
  assert.ok(blockBeta.includes('note for beta') && !blockBeta.includes('note for alpha'), blockBeta)
  // si inapoi in Global: doar fact-urile globala, niciun note de proiect
  const blockGlobal = snapshot.memorySnapshotFor('sess-move', null)
  assert.ok(blockGlobal.includes('global note stays'), blockGlobal)
  assert.ok(!blockGlobal.includes('note for beta') && !blockGlobal.includes('note for alpha'), blockGlobal)
})

/* ==== verificarile 6: search_sessions ==== */

await check('check 6: search_sessions - toate termenele, diacritice pliate, sesiunea curenta sarita, text fara rezultat', () => {
  const state = {
    sessions: [
      { id: 'cur', title: 'Current', created: 500, messages: [{ role: 'user', kind: 'text', text: 'laser cutting talk right now' }] },
      { id: 's1', title: 'Laser design', created: 300, projectId: 'p1', messages: [
        { role: 'user', kind: 'text', text: 'make a design for a laser cutting company' },
        { role: 'agent', kind: 'text', text: 'here is the laser design you asked for' },
      ] },
      { id: 's2', title: 'Cafe page', created: 400, messages: [{ role: 'user', kind: 'text', text: 'a cafe landing page' }] },
      { id: 's3', title: 'Firma', created: 200, messages: [{ role: 'user', kind: 'text', text: 'design pentru firmă laser' }] },
    ],
    projects: [{ id: 'p1', name: 'Laser Co' }],
  }
  // toate termenele trebuie sa apara: 'laser cutting' gaseste s1, nu s2
  let r = runSessionSearch(state, 'cur', { query: 'laser cutting' })
  assert.ok(r.observation.includes('Laser design'), r.observation)
  assert.ok(!r.observation.includes('Cafe page'), r.observation)
  assert.ok(r.observation.includes('Laser Co'), 'the hit must name its project')
  // sesiunea curenta e sarita: 'laser cutting talk' e doar in cur -> fara rezultat
  r = runSessionSearch(state, 'cur', { query: 'laser cutting talk' })
  assert.equal(r.observation, 'No earlier session matches "laser cutting talk".')
  // diacritice pliate: 'firma' (fara diacritice) gaseste 'firmă'
  r = runSessionSearch(state, 'cur', { query: 'design firma' })
  assert.ok(r.observation.includes('Firma'), r.observation)
  // fragmentele sunt prefixate user:/agent:
  r = runSessionSearch(state, 'cur', { query: 'laser design' })
  assert.ok(/user: |agent: /.test(r.observation), r.observation)
  // query invalid -> eroare (executeTool o intoarce in observatie)
  assert.throws(() => runSessionSearch(state, 'cur', { query: 'a' }), /query/)
  assert.throws(() => runSessionSearch(state, 'cur', { query: 'laser cutting', limit: 9 }), /limit/)
  // limit respectat
  r = runSessionSearch(state, 'cur', { query: 'laser', limit: 1 })
  const hits = r.observation.split('\n').filter((l) => /^\d+\./.test(l))
  assert.ok(hits.length <= 1, r.observation)
  // fereastra snippet-ului se termina dupa termenul gasit la pozitia cea mai
  // timpurie (nu dupa terms[0]): un termen lung gasit primul nu trebuie trunchiat
  const longWord = 'c'.repeat(170)
  const stateLong = {
    sessions: [
      { id: 'cur', title: 'Current', created: 10, messages: [] },
      { id: 's1', title: 'Long term', created: 5, messages: [
        { role: 'user', kind: 'text', text: `${longWord} sits outside with a dog nearby` },
      ] },
    ],
    projects: [],
  }
  const rLong = runSessionSearch(stateLong, 'cur', { query: `dog ${longWord}` })
  assert.ok(rLong.observation.includes(longWord), 'the earliest matched term must not be clipped: ' + rLong.observation)
})

await check('check 6: search_sessions - plafonul total de 3000 de caractere taie rezultatul', () => {
  // 5 sesiuni cu mesaje lungi care se potrivesc; limit 5 dar plafonul taie
  const longText = 'laser ' + 'x'.repeat(400)
  const sessions = Array.from({ length: 5 }, (_, i) => ({
    id: `s${i}`, title: `Hit ${i}`, created: 100 + i,
    messages: [{ role: 'user', kind: 'text', text: `${longText} ${i}` }],
  }))
  const r = runSessionSearch({ sessions, projects: [] }, 'cur', { query: 'laser', limit: 5 })
  assert.ok(r.observation.length <= 3000, `observation is ${r.observation.length} chars`)
  assert.ok(r.observation.includes('Hit'), r.observation)
})

/* ==== row 42 part 18: intent table (neschimbat) ==== */

await check('intent: phrase-urile pozitive sunt detectate, orice capitalizare, orice diacritice', async () => {
  assert.ok(intent.MEMORY_INTENT_PHRASES.length >= 5, 'the phrase list must not be empty')
  assert.equal(intent.normalizeIntentText('Ține Minte!'), 'tine minte!')
  const positives = ['Remember that I am Ada', 'tine minte ca prefer raspuns scurt', 'from now on, be concise', 'nu mai fi verbos']
  for (const p of positives) {
    const detected = intent.detectMemoryIntent(p)
    assert.ok(detected !== null, `must detect: ${p}`)
    assert.equal(detected, p.trim(), `the fact is the user's own message, trimmed: ${p}`)
  }
  const negatives = ["Don't remember this", 'never mind', 'nu mai tine minte', 'What is the weather', '']
  for (const n of negatives) assert.equal(intent.detectMemoryIntent(n), null, `must not detect: ${JSON.stringify(n)}`)
})

/* ==== row 88: guidance-ul shared + prompturile ==== */

await check('row 88: MEMORY_GUIDANCE states the persistence, the saves and the never-deny rule', () => {
  const note = shared.MEMORY_GUIDANCE
  assert.ok(typeof note === 'string' && note.length > 40, String(note))
  assert.ok(note.includes('persistent memory'), note)
  assert.ok(/remember_fact/.test(note), note)
  assert.ok(/search_sessions/.test(note), note)
  assert.ok(/Never deny having a memory/.test(note), note)
  assert.ok(/never\s+say you remembered it without a successful tool call/i.test(note), note)
  // vechea nota a fost inlocuita
  assert.equal(shared.MEMORY_PROMPT_NOTE, undefined)
})

await check('row 88: agent systemPrompt carries MEMORY_GUIDANCE; chatPrompt il interpoleaza (source guard)', () => {
  const p = prompts.systemPrompt({ workFolder: '/tmp/x', attachedFiles: [] })
  assert.ok(p.includes(shared.MEMORY_GUIDANCE), 'the agent prompt must carry the memory guidance')
  // positive control: cautarea esua pe un copy din care guidance-ul a fost scos
  assert.ok(!p.replace(shared.MEMORY_GUIDANCE, '').includes(shared.MEMORY_GUIDANCE), 'the guidance search cannot fail')
  // chatPrompt.ts interpoleaza MEMORY_GUIDANCE
  const chatSrc = readFileSync(fileURLToPath(new URL('../src/shared/chatPrompt.ts', import.meta.url)), 'utf8')
  const re = /\$\{MEMORY_GUIDANCE\}/
  assert.ok(re.test('text ${MEMORY_GUIDANCE} more'), 'positive control: the pattern must match an interpolation')
  assert.ok(!re.test('text without the note'), 'the pattern must miss text without the interpolation')
  assert.ok(re.test(chatSrc), 'chatPrompt must interpolate the shared MEMORY_GUIDANCE')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_MEMORY_TESTS_PASSED')