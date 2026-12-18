#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Unit testele memoriei automate (row 03): M1-M8 din planul §4.1, plus
 * constantele si helper-ele pure (pragul de 4 mesaje, throttle-ul de 60 s,
 * parseOps, formatMemoryBlock, applyOps, selectContextFacts, formatFactsBlock)
 * si regulile de scope
 * ale tool-urilor remember_fact/forget_fact prin executeTool (decizia (a)).
 *
 * memory.ts e liber de electron (decizia (b)) deci nu are nevoie de stub;
 * tools.ts il trage pe files.ts, care importa electron la nivel de modul,
 * asa ca 'electron' e mapat pe un stub (pattern-ul din test-projects.mjs).
 * Fiecare verificare are un positive control unde un pass vidar ar fi posibil.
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

const fact = (id, text, scope, updatedAt) => ({ id, fact: text, scope, source: 'explicit', updatedAt })

/* ---------------- M1: addFact + listFacts round-trip ---------------- */

await check('M1: addFact + listFacts round-trip, shape { id, fact, scope, source, updatedAt }', async () => {
  const dir = await freshDir()
  const added = await memory.addFact('The user prefers terse answers', 'global', 'explicit')
  assert.ok(added, 'addFact returned null on a fresh fact')
  assert.match(added.id, /^mem-[0-9a-f]{8}$/, `id shape wrong: ${added.id}`)
  assert.equal(added.fact, 'The user prefers terse answers')
  assert.equal(added.scope, 'global')
  assert.equal(added.source, 'explicit')
  assert.equal(typeof added.updatedAt, 'number')
  const list = await memory.listFacts()
  assert.equal(list.length, 1)
  assert.equal(list[0].id, added.id)
  // pe disc: version 1 + facts, parsabil
  const disk = JSON.parse(await fs.readFile(join(dir, 'memory.json'), 'utf8'))
  assert.equal(disk.version, 1)
  assert.equal(disk.facts.length, 1)
  assert.equal(disk.facts[0].id, added.id)
})

/* ---------------- M2: dedupe (positive control) ---------------- */

await check('M2: dedupe - aceeasi fact normalizata de doua ori = ONE intrare refresh-uiata', async () => {
  await freshDir()
  const a = await memory.addFact('User likes coffee', 'global', 'explicit')
  const dup = await memory.addFact('user   likes COFFEE ', 'global', 'explicit')
  assert.equal(dup, null, 'a duplicate refresh must return null')
  const list = await memory.listFacts()
  assert.equal(list.length, 1, 'the duplicate created a second entry')
  assert.equal(list[0].id, a.id, 'the refresh replaced the entry instead of keeping the same one')
  assert.equal(list[0].fact, 'user   likes COFFEE', 'the refreshed entry kept the old text')
  assert.ok(list[0].updatedAt >= a.updatedAt)
  // positive control: o fact diferita se adauga totusi
  const other = await memory.addFact('User likes tea', 'global', 'explicit')
  assert.ok(other !== null)
  assert.equal((await memory.listFacts()).length, 2)
  // positive control: alt scope, acelasi text = intrare separată
  const proj = await memory.addFact('User likes coffee', 'proj-x', 'explicit')
  assert.ok(proj !== null)
  assert.equal((await memory.listFacts()).length, 3)
  // fact goală -> null, nimic scris
  assert.equal(await memory.addFact('   ', 'global', 'explicit'), null)
  assert.equal((await memory.listFacts()).length, 3)
})

/* ---------------- M3: plafonul de 40 ---------------- */

await check('M3: 45 facte tin exact 40, cele mai vechi dupa updatedAt se evictueaza', async () => {
  await freshDir()
  for (let i = 1; i <= 45; i++) await memory.addFact(`fact number ${i}`, 'global', 'explicit')
  const list = await memory.listFacts()
  assert.equal(list.length, 40, `expected 40 facts, got ${list.length}`)
  const texts = new Set(list.map((f) => f.fact))
  assert.ok(!texts.has('fact number 1'), 'the oldest fact survived')
  assert.ok(!texts.has('fact number 5'), 'a middle-old fact survived')
  assert.ok(texts.has('fact number 6'), 'the 6th fact was evicted')
  assert.ok(texts.has('fact number 45'), 'the newest fact was evicted')
  // un plafon per fisier, comun tuturor scope-urilor
  await memory.addFact('cross scope fact', 'proj-y', 'auto')
  const after = await memory.listFacts()
  assert.equal(after.length, 40, 'the ceiling is not shared across scopes')
  assert.ok(after.some((f) => f.fact === 'cross scope fact'))
  assert.ok(!after.some((f) => f.fact === 'fact number 6'), 'the new fact did not evict the oldest')
})

/* ---------------- M4: separarea scope-urilor ---------------- */

await check('M4: listFacts(projectId) = global + proiectul; listFacts(global) = doar global', async () => {
  await freshDir()
  await memory.addFact('global fact', 'global', 'explicit')
  await memory.addFact('project fact one', 'proj-abc', 'explicit')
  await memory.addFact('other project fact', 'proj-def', 'explicit')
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
  const a = await memory.addFact('to remove', 'global', 'explicit')
  const b = await memory.addFact('to keep', 'global', 'explicit')
  assert.equal(await memory.removeFact(a.id), true)
  const list = await memory.listFacts()
  assert.equal(list.length, 1)
  assert.equal(list[0].id, b.id)
  assert.equal(await memory.removeFact('mem-unknown1'), false, 'an unknown id must return false')
  assert.equal((await memory.listFacts()).length, 1, 'the failed remove changed the file')
  assert.equal(await memory.removeFact(''), false)
  assert.equal(await memory.removeFact(undefined), false)
})

/* ---------------- M6: scriere atomica + fisier corupt ---------------- */

await check('M6: dupa saveMemory nu raman temp-uri; memory.json corupt incarca gol, niciodata nu arunca', async () => {
  const dir = await freshDir()
  await memory.addFact('x', 'global', 'explicit')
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
  // forma junk: doar intrarile bine formate supravietuiesc
  await fs.writeFile(join(dir, 'memory.json'), JSON.stringify({
    version: 1,
    facts: [
      { id: 'mem-good01', fact: 'ok', scope: 'global', source: 'auto', updatedAt: 1 },
      { bad: true },
      { id: '', fact: 'no id', scope: 'global', source: 'explicit', updatedAt: 1 },
      { id: 'mem-noscope', fact: 'no scope', scope: '', source: 'explicit', updatedAt: 1 },
    ],
  }), 'utf8')
  const kept = await memory.loadMemory()
  assert.equal(kept.facts.length, 1)
  assert.equal(kept.facts[0].id, 'mem-good01')
  assert.equal(kept.facts[0].source, 'auto')
  // positive control: addFact pe un fisier corupt functioneaza dupa reset
  await fs.writeFile(join(dir, 'memory.json'), '{oops', 'utf8')
  const added = await memory.addFact('after corrupt', 'global', 'explicit')
  assert.ok(added !== null)
  assert.equal((await memory.listFacts()).length, 1)
})

/* ---------------- M7: plafonul de ~1200 de caractere ai blocului de context ---------------- */

await check('M7: cu 40 facte incarcate, blocul de context nu depaseste ~1200 charactere', async () => {
  await freshDir()
  for (let i = 0; i < 40; i++) await memory.addFact(`fact ${i} with some padding to make it longer`, 'global', 'explicit')
  // factsForContext e sincron si citeste cache-ul: bucla apeleaza loadMemory intai
  await memory.loadMemory()
  const ctxFacts = memory.factsForContext('global')
  assert.ok(ctxFacts.length > 0, 'factsForContext returned nothing with 40 facts loaded')
  assert.ok(ctxFacts.length < 40, 'the cap did not bite with 40 facts loaded (positive control)')
  const block = shared.formatFactsBlock(ctxFacts.map((f) => f.fact))
  assert.ok(block.length <= shared.FACTS_CONTEXT_MAX_CHARS, `block is ${block.length} chars`)
  assert.ok(block.startsWith(shared.FACTS_BLOCK_HEADER))
  // cache-ul rece (fara loadMemory) da gol: citirea sincrona e reala
  memory.initMemoryDir(await fs.mkdtemp(join(tmpdir(), 'purr-memory-cold-')))
  assert.deepEqual(memory.factsForContext('global'), [])
})

/* ---------------- M8: parseOps (the curator's operation parser) ---------------- */

await check('M8: parseOps - a string array becomes add ops (the old shape keeps working); op objects are validated', () => {
  const { parseOps } = memory
  assert.deepEqual(parseOps('```json\n["fact one", "fact two"]\n```'), [{ op: 'add', fact: 'fact one' }, { op: 'add', fact: 'fact two' }])
  assert.deepEqual(parseOps('Sure: [{"op": "add", "fact": "only fact"}] done'), [{ op: 'add', fact: 'only fact' }])
  // paranteze in interiorul stringurilor nu dezechilibreaza extractorul
  assert.deepEqual(parseOps('["a [b] c", "d"]'), [{ op: 'add', fact: 'a [b] c' }, { op: 'add', fact: 'd' }])
  assert.deepEqual(parseOps('["escaped \\" bracket ] here"]'), [{ op: 'add', fact: 'escaped " bracket ] here' }])
  // op objects: update and delete carry their id
  assert.deepEqual(
    parseOps('[{"op":"update","id":"mem-1","fact":"new"},{"op":"delete","id":"mem-2"}]', ['mem-1', 'mem-2']),
    [{ op: 'update', id: 'mem-1', fact: 'new' }, { op: 'delete', id: 'mem-2' }],
  )
  // unknown ids are dropped when the allowed list is given; without it they stay
  assert.deepEqual(parseOps('[{"op":"delete","id":"mem-x"}]', ['mem-1']), [])
  assert.deepEqual(parseOps('[{"op":"delete","id":"mem-x"}]'), [{ op: 'delete', id: 'mem-x' }])
  // malformed items are ignored, never throw
  assert.deepEqual(parseOps('[{"op":"nope","fact":"x"},{"op":"add"},{"op":"add","fact":"  "},{"op":"update","id":"mem-1"},{"op":"update","id":"mem-1","fact":"ok"}]', ['mem-1']), [{ op: 'update', id: 'mem-1', fact: 'ok' }])
  // invalid: [] and never a throw
  assert.deepEqual(parseOps('not json at all'), [])
  assert.deepEqual(parseOps('{"answer": "x"}'), [], 'an object is not an array of operations')
  assert.deepEqual(parseOps('["unterminated"'), [])
  assert.deepEqual(parseOps(''), [])
  assert.deepEqual(parseOps('   '), [])
  assert.deepEqual(parseOps(null), [])
  // non-string items drop, strings are trimmed
  assert.deepEqual(parseOps('["  spaced  ", 42, null, ""]'), [{ op: 'add', fact: 'spaced' }])
  // the per-run cap: a greedy reply cannot rewrite the whole memory
  assert.equal(parseOps('["a","b","c","d","e","f","g"]').length, memory.EXTRACT_MAX_OPS)
})

/* ---------------- constantele + helper-ele pure (decizia (b)) ---------------- */

await check('row 03: EXTRACT_PROMPT, EXTRACT_MAX_TOKENS, pragul si throttle-ul pure', () => {
  assert.equal(memory.EXTRACT_MAX_TOKENS, 256)
  assert.equal(memory.EXTRACT_MIN_NEW_MESSAGES, 4)
  assert.equal(memory.EXTRACT_THROTTLE_MS, 60_000)
  // the curator prompt (2026-12-17): operations, ids restricted to the shown
  // memory, per-run cap
  assert.ok(memory.EXTRACT_PROMPT.includes('JSON array of operations'))
  assert.ok(memory.EXTRACT_PROMPT.includes('At most 5 operations'))
  assert.ok(memory.EXTRACT_PROMPT.includes('Only ids present in the Current memory block'))
  assert.equal(memory.EXTRACT_PROMPT.split('\n').length, 4)
  // pragul: >= 4 mesaje noi de la ultima extragere
  assert.equal(memory.meetsExtractThreshold(0, 4), true)
  assert.equal(memory.meetsExtractThreshold(0, 3), false)
  assert.equal(memory.meetsExtractThreshold(10, 14), true)
  assert.equal(memory.meetsExtractThreshold(10, 13), false)
  // throttle-ul: cel mult o data la 60 s per sesiune
  assert.equal(memory.extractThrottleAllows(undefined, 12345), true)
  assert.equal(memory.extractThrottleAllows(1000, 61000), true)
  assert.equal(memory.extractThrottleAllows(1000, 60999), false)
  assert.equal(memory.extractThrottleAllows(1000, 1000), false)
  // cheia de dedupe
  assert.equal(memory.normalizeFactKey('  User   Likes COFFEE '), 'user likes coffee')
  // plafonul de facte + limita de caractere
  assert.equal(memory.MAX_MEMORY_FACTS, 40)
  assert.equal(memory.MEMORY_FACT_MAX_CHARS, 300)
  // addFact taie la 300 de caractere
  const long = 'y'.repeat(400)
  return freshDir().then(async () => {
    const added = await memory.addFact(long, 'global', 'explicit')
    assert.equal(added.fact.length, 300)
  })
})

/* ---------------- shared/memory.ts: selectie + formatare (decizia (d)) ---------------- */

await check('row 03 (d): selectContextFacts ordinea global-prim-proiect, fiecare cele mai noi primele', () => {
  const facts = [
    fact('mem-1', 'old global', 'global', 100),
    fact('mem-2', 'new global', 'global', 300),
    fact('mem-3', 'project fact', 'proj-a', 200),
    fact('mem-4', 'other project', 'proj-b', 400),
  ]
  assert.deepEqual(shared.selectContextFacts(facts, 'proj-a').map((f) => f.id), ['mem-2', 'mem-1', 'mem-3'])
  assert.deepEqual(shared.selectContextFacts(facts, 'global').map((f) => f.id), ['mem-2', 'mem-1'])
  assert.deepEqual(shared.selectContextFacts(facts, null).map((f) => f.id), ['mem-2', 'mem-1'])
  // pozitive control: ordinea nu e cea din fisier
  assert.notDeepEqual(shared.selectContextFacts(facts, 'proj-a').map((f) => f.id), ['mem-1', 'mem-2', 'mem-3'])
})

await check('row 03 (d): formatFactsBlock - header unic, lista goală = niciun bloc', () => {
  assert.equal(shared.FACTS_BLOCK_HEADER, "Known facts about the user and this project (from purr's memory, global first, each group newest first):")
  assert.equal(shared.formatFactsBlock([]), '')
  assert.equal(
    shared.formatFactsBlock(['a', 'b']),
    "Known facts about the user and this project (from purr's memory, global first, each group newest first):\n- a\n- b",
  )
  // positive control: un header gol nu apare niciodata
  assert.ok(!shared.formatFactsBlock(['x']).endsWith(':'))
})

await check('row 03 (d): plafonul de 1200 din selectContextFacts taie exact la limită', () => {
  const many = []
  for (let i = 0; i < 40; i++) many.push(fact(`mem-${i}`, `fact ${i} `.padEnd(60, 'x'), 'global', 1000 + i))
  const capped = shared.selectContextFacts(many, 'global')
  assert.ok(capped.length < 40, 'the cap did not bite (positive control)')
  const block = shared.formatFactsBlock(capped.map((f) => f.fact))
  assert.ok(block.length <= shared.FACTS_CONTEXT_MAX_CHARS, `block is ${block.length} chars`)
  // cea mai noua prima
  assert.equal(capped[0].id, 'mem-39')
  // o singura fact de 300 de caractere intra mereu (factele au max 300)
  const one = shared.selectContextFacts([fact('mem-z', 'y'.repeat(300), 'global', 1)], 'global')
  assert.equal(one.length, 1)
})

/* ---------------- 2026-12-17 curator: the memory block and the apply loop ---------------- */

await check('2026-12-17 curator: formatMemoryBlock lists id<TAB>fact, caps, and an empty memory says (none)', () => {
  const facts = [fact('mem-1', 'a fact', 'global', 1), fact('mem-2', 'b'.repeat(300), 'global', 2)]
  const block = memory.formatMemoryBlock(facts)
  assert.ok(block.startsWith('Current memory'))
  // the helper's facts are explicit: shown, marked [user] (owner 2026-12-18)
  assert.ok(block.includes('mem-1\t[user] a fact'))
  assert.ok(block.includes(`mem-2\t[user] ${'b'.repeat(300)}`))
  const autoBlock = memory.formatMemoryBlock([{ ...fact('mem-3', 'auto fact', 'global', 3), source: 'auto' }])
  assert.ok(autoBlock.includes('mem-3\tauto fact') && !autoBlock.includes('[user]'), autoBlock)
  assert.equal(memory.formatMemoryBlock([]), 'Current memory (id<TAB>fact): (none)')
  // a full 40-fact memory stays inside the cap
  const many = Array.from({ length: 40 }, (_, i) => fact(`mem-${i}`, 'x'.repeat(300), 'global', i))
  const capped = memory.formatMemoryBlock(many)
  assert.ok(capped.length <= memory.MEMORY_BLOCK_MAX_CHARS + 40, `block is ${capped.length} chars`)
  assert.ok(capped.split('\n').length < 41, 'the cap did not bite (positive control)')
})

await check('2026-12-17 curator: applyOps applies add/update/delete and counts them; an unknown id counts for nothing', async () => {
  await freshDir()
  const a = await memory.addFact('old', 'global', 'auto')
  const applied = await memory.applyOps([
    { op: 'add', fact: 'brand new' },
    { op: 'update', id: a.id, fact: 'replaced' },
    { op: 'delete', id: 'mem-unknown1' },
  ], 'global')
  assert.equal(applied, 2, 'the unknown delete must not count')
  const list = await memory.listFacts('global')
  assert.deepEqual(list.map((f) => f.fact).sort(), ['brand new', 'replaced'])
})

await check('owner 2026-12-18 curator: the background extraction never updates or deletes a fact the user saved', async () => {
  await freshDir()
  const mine = await memory.addFact('User name is Ada', 'global', 'explicit')
  const auto = await memory.addFact('User likes short answers', 'global', 'auto')
  const facts = await memory.listFacts('global')
  // the editable ids are the auto ones only
  assert.deepEqual(memory.curatorEditableIds(facts), [auto.id])
  // parseOps with those ids drops an op on the explicit fact
  const ops = memory.parseOps(JSON.stringify([
    { op: 'update', id: mine.id, fact: 'User name is Bob' },
    { op: 'delete', id: mine.id },
    { op: 'update', id: auto.id, fact: 'User likes very short answers' },
  ]), memory.curatorEditableIds(facts))
  assert.deepEqual(ops, [{ op: 'update', id: auto.id, fact: 'User likes very short answers' }])
  // applyOps refuses on its own too, even when the ops reach it unfiltered
  const applied = await memory.applyOps([
    { op: 'update', id: mine.id, fact: 'User name is Bob' },
    { op: 'delete', id: mine.id },
    { op: 'delete', id: auto.id },
  ], 'global')
  assert.equal(applied, 1, 'only the auto delete may land')
  assert.deepEqual((await memory.listFacts('global')).map((f) => f.fact), ['User name is Ada'])
})

/* ---------------- tool-urile de memorie prin executeTool (decizia (a)) ---------------- */

await check('row 03 (a): remember_fact - scope omitted/proiect/global, id-uri vazute de model in observatii', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  const projCtx = { workFolder: null, attachedFiles: [], projectId: 'proj-tool' }

  // scope omis cu proiect de sesiune -> scope-ul proiectului
  let r = await executeTool({ id: 'c1', name: 'remember_fact', args: { fact: 'tool fact one' } }, projCtx)
  assert.equal(r.ok, true, r.observation)
  let facts = await memory.listFacts('proj-tool')
  assert.equal(facts.length, 1)
  assert.equal(facts[0].scope, 'proj-tool')
  assert.equal(facts[0].source, 'explicit')
  assert.ok(r.observation.includes(facts[0].id), 'the observation must carry the id so forget_fact can use it')

  // scope omis fara proiect -> global
  r = await executeTool({ id: 'c2', name: 'remember_fact', args: { fact: 'tool fact two' } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok((await memory.listFacts('global')).some((f) => f.fact === 'tool fact two'))

  // "global" explicit
  r = await executeTool({ id: 'c3', name: 'remember_fact', args: { fact: 'g fact', scope: 'global' } }, projCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok((await memory.listFacts('global')).some((f) => f.fact === 'g fact'))

  // "project" fara proiect de sesiune -> observatie de eroare, nimic scris
  const before = (await memory.listFacts()).length
  r = await executeTool({ id: 'c4', name: 'remember_fact', args: { fact: 'nope', scope: 'project' } }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.startsWith('TOOL ERROR:'), r.observation)
  assert.equal((await memory.listFacts()).length, before, 'a refused call wrote something')

  // orice alta valoare -> observatie de eroare, nimic scris
  r = await executeTool({ id: 'c5', name: 'remember_fact', args: { fact: 'nope', scope: 'proj-whatever' } }, projCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('Unknown remember_fact scope'))
  assert.equal((await memory.listFacts()).length, before, 'a refused call wrote something')

  // fact lipsa -> eroare
  r = await executeTool({ id: 'c6', name: 'remember_fact', args: { fact: '   ' } }, baseCtx)
  assert.equal(r.ok, false)

  // duplicat -> ok, intrarea existenta se refresh-uieste, nu se dubleaza
  r = await executeTool({ id: 'c7', name: 'remember_fact', args: { fact: 'TOOL FACT TWO', scope: 'global' } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('Already remembered'), r.observation)
  const dupes = (await memory.listFacts('global')).filter((f) => memory.normalizeFactKey(f.fact) === 'tool fact two')
  assert.equal(dupes.length, 1)
})

await check('row 03 (a): forget_fact - id existent, id necunoscut, orFact normalizat', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  const projCtx = { workFolder: null, attachedFiles: [], projectId: 'proj-tool' }
  await executeTool({ id: 'g1', name: 'remember_fact', args: { fact: 'global to forget', scope: 'global' } }, baseCtx)
  const gfact = (await memory.listFacts('global')).find((f) => f.fact === 'global to forget')

  // id existent
  let r = await executeTool({ id: 'f1', name: 'forget_fact', args: { id: gfact.id } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(!(await memory.listFacts('global')).some((f) => f.id === gfact.id))

  // id necunoscut -> eroare
  r = await executeTool({ id: 'f2', name: 'forget_fact', args: { id: 'mem-unknown1' } }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('Unknown memory id'), r.observation)

  // nici id nici orFact -> eroare
  r = await executeTool({ id: 'f3', name: 'forget_fact', args: {} }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.startsWith('TOOL ERROR:'))

  // orFact: match normalizat printre global + proiectul sesiunii
  await executeTool({ id: 'g2', name: 'remember_fact', args: { fact: 'Mixed Case Fact' } }, projCtx)
  await executeTool({ id: 'g3', name: 'remember_fact', args: { fact: 'project only fact' } }, projCtx)
  r = await executeTool({ id: 'f4', name: 'forget_fact', args: { orFact: 'mixed   case FACT' } }, projCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(!(await memory.listFacts('proj-tool')).some((f) => f.fact === 'Mixed Case Fact'))

  // orFact dintr-un proiect inexistent in scope-ul sesiunii: nu se atinge
  r = await executeTool({ id: 'f5', name: 'forget_fact', args: { orFact: 'project only fact' } }, baseCtx)
  assert.equal(r.ok, false, 'a fact of another project must not match without a session project')
  assert.ok((await memory.listFacts('proj-tool')).some((f) => f.fact === 'project only fact'))
  // cu proiectul sesiunii, se gaseste
  r = await executeTool({ id: 'f6', name: 'forget_fact', args: { orFact: 'project only fact' } }, projCtx)
  assert.equal(r.ok, true, r.observation)

  // orFact fara nicio potrivire -> eroare
  r = await executeTool({ id: 'f7', name: 'forget_fact', args: { orFact: 'nothing like this' } }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('No memory fact matches'), r.observation)
})

/* ==== 2026-12-17: full memory management (list/update/substring/guard) ==== */

await check('2026-12-17: updateFact replaces the text in place, id and scope stay; unknown id or empty text -> false', async () => {
  await freshDir()
  const a = await memory.addFact('old text', 'global', 'explicit')
  const b = await memory.addFact('keep me', 'proj-x', 'explicit')
  assert.equal(await memory.updateFact(a.id, 'new text'), true)
  const list = await memory.listFacts()
  assert.equal(list.length, 2, 'updateFact created or dropped an entry')
  const upd = list.find((f) => f.id === a.id)
  assert.equal(upd.fact, 'new text')
  assert.equal(upd.scope, 'global', 'the update changed the scope')
  assert.ok(upd.updatedAt >= a.updatedAt)
  // unknown id / empty text: false, nothing written
  assert.equal(await memory.updateFact('mem-unknown1', 'x'), false)
  assert.equal(await memory.updateFact(a.id, '   '), false)
  assert.equal((await memory.listFacts()).length, 2, 'a refused update changed the file')
  // capped at 300 characters
  assert.equal(await memory.updateFact(b.id, 'z'.repeat(400)), true)
  assert.equal((await memory.listFacts()).find((f) => f.id === b.id).fact.length, 300)
})

await check('2026-12-17: list_facts shows ids + text to the model; an empty memory gets its own message', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  const projCtx = { workFolder: null, attachedFiles: [], projectId: 'proj-tool' }
  // empty memory
  let r = await executeTool({ id: 'l1', name: 'list_facts', args: {} }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('empty'), r.observation)
  // with facts: id, text, scope, source
  await executeTool({ id: 'l2', name: 'remember_fact', args: { fact: 'listed fact one', scope: 'global' } }, baseCtx)
  const pf = await executeTool({ id: 'l3', name: 'remember_fact', args: { fact: 'listed project fact' } }, projCtx)
  const pid = pf.observation.match(/mem-[0-9a-f]{8}/)[0]
  r = await executeTool({ id: 'l4', name: 'list_facts', args: {} }, projCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('listed fact one'), r.observation)
  assert.ok(r.observation.includes('listed project fact'), r.observation)
  assert.ok(r.observation.includes(pid), 'the project fact id must be listed so forget/update can use it')
  assert.ok(r.observation.includes('[global]') && r.observation.includes('[project]'), r.observation)
  // another project's fact does not leak into this session's list
  r = await executeTool({ id: 'l5', name: 'list_facts', args: {} }, baseCtx)
  assert.ok(!r.observation.includes('listed project fact'), 'another project fact leaked into a session without it')
})

await check('2026-12-17: remember_fact with an id updates in place; unknown id -> error, nothing written', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  await executeTool({ id: 'u1', name: 'remember_fact', args: { fact: 'first version', scope: 'global' } }, baseCtx)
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
  // id with an empty fact -> error (fact missing), nothing written
  r = await executeTool({ id: 'u4', name: 'remember_fact', args: { id: f.id, fact: '  ' } }, baseCtx)
  assert.equal(r.ok, false)
})

await check('2026-12-17: forget_fact orFact = normalized substring in both directions, every match goes', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  await executeTool({ id: 's1', name: 'remember_fact', args: { fact: 'User likes coffee in the morning', scope: 'global' } }, baseCtx)
  await executeTool({ id: 's2', name: 'remember_fact', args: { fact: 'coffee with oat milk', scope: 'global' } }, baseCtx)
  await executeTool({ id: 's3', name: 'remember_fact', args: { fact: 'User likes tea', scope: 'global' } }, baseCtx)
  // substring: 'COFFEE' catches both coffee facts, any capitalization
  let r = await executeTool({ id: 's4', name: 'forget_fact', args: { orFact: 'COFFEE' } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('2'), r.observation)
  const left = await memory.listFacts('global')
  assert.deepEqual(left.map((f) => f.fact), ['User likes tea'])
  // reverse direction: a query longer than the fact catches the contained fact
  await executeTool({ id: 's5', name: 'remember_fact', args: { fact: 'likes tea', scope: 'global' } }, baseCtx)
  r = await executeTool({ id: 's6', name: 'forget_fact', args: { orFact: 'please forget that User likes tea now' } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(!(await memory.listFacts('global')).some((f) => f.fact === 'User likes tea'))
  // exact match still works (regression: the old behavior)
  await executeTool({ id: 's7', name: 'remember_fact', args: { fact: 'Mixed Case Fact', scope: 'global' } }, baseCtx)
  r = await executeTool({ id: 's8', name: 'forget_fact', args: { orFact: 'mixed   case FACT' } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.ok(!(await memory.listFacts('global')).some((f) => f.fact === 'Mixed Case Fact'))
  // no match -> error
  r = await executeTool({ id: 's9', name: 'forget_fact', args: { orFact: 'nothing like this' } }, baseCtx)
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('No memory fact matches'), r.observation)
})

await check('forget_fact orFact: a short or generic text never wipes the memory', async () => {
  await freshDir()
  const baseCtx = { workFolder: null, attachedFiles: [] }
  for (const [i, fact] of ['User likes tea', 'User lives in Cluj', 'User codes in Go', 'User wakes at 6'].entries()) {
    await executeTool({ id: `g${i}`, name: 'remember_fact', args: { fact, scope: 'global' } }, baseCtx)
  }
  // 'user' is in all four: refused, nothing removed, the model is sent to the ids
  let r = await executeTool({ id: 'g9', name: 'forget_fact', args: { orFact: 'user' } }, baseCtx)
  assert.equal(r.ok, false, r.observation)
  assert.ok(r.observation.includes('list_facts'), r.observation)
  assert.equal((await memory.listFacts('global')).length, 4)
  // a text under 4 chars never matches as a substring
  r = await executeTool({ id: 'g10', name: 'forget_fact', args: { orFact: 'Go' } }, baseCtx)
  assert.equal(r.ok, false, r.observation)
  assert.equal((await memory.listFacts('global')).length, 4)
  // an exact match still removes just that fact
  r = await executeTool({ id: 'g11', name: 'forget_fact', args: { orFact: 'user likes tea' } }, baseCtx)
  assert.equal(r.ok, true, r.observation)
  assert.deepEqual((await memory.listFacts('global')).map((f) => f.fact).sort(), ['User codes in Go', 'User lives in Cluj', 'User wakes at 6'])
})

await check('2026-12-17: anti-revival guard - a forget-marked session stops the auto extraction, remember_fact lifts it', async () => {
  const { isForgetSession, markForgetSession, clearForgetSession } = await import('../src/main/domains/agent-runtime/internal/tools/skillMemoryTools.ts')
  await freshDir()
  const ctx = { workFolder: null, attachedFiles: [], sessionId: 'sess-guard' }
  // a session that forgot nothing is not guarded (positive control for the no-op)
  assert.equal(isForgetSession('sess-guard'), false)
  assert.equal(isForgetSession(undefined), false)
  // an explicit forget marks the session
  await executeTool({ id: 'gr1', name: 'remember_fact', args: { fact: 'a fact to be forgotten', scope: 'global' } }, ctx)
  const r = await executeTool({ id: 'gr2', name: 'forget_fact', args: { orFact: 'a fact to be forgotten' } }, ctx)
  assert.equal(r.ok, true, r.observation)
  assert.equal(isForgetSession('sess-guard'), true, 'the forget did not guard the session')
  // an explicit remember (any session) lifts the guard
  await executeTool({ id: 'gr3', name: 'remember_fact', args: { fact: 'a new fact', scope: 'global' } }, ctx)
  assert.equal(isForgetSession('sess-guard'), false, 'the explicit remember did not lift the guard')
  // sessions do not contaminate each other
  markForgetSession('sess-a')
  assert.equal(isForgetSession('sess-b'), false)
  clearForgetSession('sess-a')
  assert.equal(isForgetSession('sess-a'), false)
  // auto extraction for a guarded session: { extracted: 0 } without consuming the trigger
  const extract = await import('../src/main/domains/agent-runtime/internal/memoryExtract.ts')
  markForgetSession('sess-guard2')
  const res = await extract.extractFactsForSession('sess-guard2')
  assert.deepEqual(res, { extracted: 0 }, 'a guarded session must not extract')
  clearForgetSession('sess-guard2')
})

/* ==== row 42 part 18: the intent table of the plain-chat memory request ==== */

await check('intent: the positive phrases of the row are detected, any case, any diacritics', async () => {
  // positive controls for the table itself: the folding works and the lists
  // are not empty (a pass with no phrases would be a pass with no intent)
  assert.ok(intent.MEMORY_INTENT_PHRASES.length >= 5, 'the phrase list must not be empty')
  assert.equal(intent.normalizeIntentText('Ține Minte!'), 'tine minte!')
  // review 1 F3: î folds to i, ș/ş to s, ț/ţ to t, ă/â to a
  assert.equal(intent.normalizeIntentText('Îți ȘI ăla ţară'), 'iti si ala tara')
  const positives = [
    'Remember that I am Ada',
    'remember my name is Ada',
    'REMEMBER: I work with Astro',
    'tine minte ca prefer raspuns scurt',
    'ține minte: lucrez cu Astro',
    'Ține minte că prefer româna',
    'De acum răspunde în română',
    'de acum, fii concis',
    'from now on, be concise',
    'From now on always answer in Romanian',
    'nu mai fi verbos',
    'Nu mai folosi taburi',
    // 2026-12-17: the typo-tolerant stem - "tine mine" (missing t) is a save
    // request too; the real defect behind it was a name never saved
    'tine mine ca ma cheama Ada',
  ]
  for (const p of positives) {
    const fact = intent.detectMemoryIntent(p)
    assert.ok(fact !== null, `must detect: ${p}`)
    assert.equal(fact, p.trim(), `the fact is the user's own message, trimmed: ${p}`)
  }
})

await check('intent: the negative phrases never save, even when they contain a positive one', async () => {
  assert.ok(intent.MEMORY_INTENT_NEGATIONS.length >= 5, 'the negation list must not be empty')
  const negatives = [
    "Don't remember this",
    'do not remember me',
    'do you remember my name?',
    'never mind',
    'nevermind',
    'nu mai tine minte',
    'nu mai ține minte',
    'nu memora asta',
    'nu mai memora',
    // a phrase must start a word: 'tine min' sits inside 'contine minim'
    'textul contine minim trei cuvinte',
    'Fișierul conține minimum doi parametri',
    'What is the weather in Bucharest',
    'explain the difference',
    '',
    '   ',
  ]
  for (const n of negatives) {
    assert.equal(intent.detectMemoryIntent(n), null, `must not detect: ${JSON.stringify(n)}`)
  }
})

/* ==== row 42 part 19: the model knows it has a memory ==== */

await check('prompt: the shared note states the persistence, both saves and the never-deny rule', async () => {
  const note = shared.MEMORY_PROMPT_NOTE
  assert.ok(typeof note === 'string' && note.length > 40, String(note))
  assert.ok(note.includes('persist across sessions'), note)
  assert.ok(note.includes('automatically'), note)
  assert.ok(note.includes('explicitly'), note)
  assert.ok(/never deny/i.test(note), note)
  // 2026-12-17: the save-before-confirm rule (the model confirmed verbally
  // without a tool call and the fact never reached memory.json)
  assert.ok(/remember_fact/.test(note), note)
  assert.ok(/never say you remembered/i.test(note), note)
})

await check('prompt: the agent systemPrompt carries the note (row 48: the one prompt)', async () => {
  // row 48 part 1: the mode argument is gone - systemPrompt(ctx) is the one
  // prompt of every run; it still carries the memory note
  const p = prompts.systemPrompt({ workFolder: '/tmp/x', attachedFiles: [] })
  assert.ok(p.includes(shared.MEMORY_PROMPT_NOTE), 'the agent prompt must carry the memory note')
  // positive control: the very same search fails on a copy the note was
  // removed from (the hit above is the positive case)
  assert.ok(!p.replace(shared.MEMORY_PROMPT_NOTE, '').includes(shared.MEMORY_PROMPT_NOTE), 'the note search cannot fail')
})

await check('prompt: the plain chat systemPromptBase interpolates the same note (source guard)', async () => {
  // row 52: the chat prompt text lives in shared/chatPrompt.ts now
  const mainPath = fileURLToPath(new URL('../src/shared/chatPrompt.ts', import.meta.url))
  const src = readFileSync(mainPath, 'utf8')
  // positive controls: the pattern matches an interpolation and misses plain text
  const re = /\$\{MEMORY_PROMPT_NOTE\}/
  assert.ok(re.test('text ${MEMORY_PROMPT_NOTE} more'), 'positive control: the pattern must match an interpolation')
  assert.ok(!re.test('text without the note'), 'the pattern must miss text without the interpolation')
  assert.ok(re.test(src), 'systemPromptBase must interpolate the shared MEMORY_PROMPT_NOTE')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_MEMORY_TESTS_PASSED')