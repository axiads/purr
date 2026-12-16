#!/usr/bin/env node
/**
 * Unit testele memoriei automate (row 03): M1-M8 din planul §4.1, plus
 * constantele si helper-ele pure (pragul de 4 mesaje, throttle-ul de 60 s,
 * parseExtracted, selectContextFacts, formatFactsBlock) si regulile de scope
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

/* ---------------- M8: parseExtracted ---------------- */

await check('M8: parseExtracted pe array valid (fenced) da factele; JSON invalid da [] fara sa arunce', () => {
  const { parseExtracted } = memory
  assert.deepEqual(parseExtracted('```json\n["fact one", "fact two"]\n```'), ['fact one', 'fact two'])
  assert.deepEqual(parseExtracted('Sure: ["only fact"] done'), ['only fact'])
  // paranteze in interiorul stringurilor nu dezechilibreaza extractorul
  assert.deepEqual(parseExtracted('["a [b] c", "d"]'), ['a [b] c', 'd'])
  assert.deepEqual(parseExtracted('["escaped \\" bracket ] here"]'), ['escaped " bracket ] here'])
  // invalid: [] si niciodata aruncare
  assert.deepEqual(parseExtracted('not json at all'), [])
  assert.deepEqual(parseExtracted('{"answer": "x"}'), [], 'un object nu e un array de facte')
  assert.deepEqual(parseExtracted('["unterminated"'), [])
  assert.deepEqual(parseExtracted(''), [])
  assert.deepEqual(parseExtracted('   '), [])
  assert.deepEqual(parseExtracted(null), [])
  // itemele non-string se elimina, stringurile se taie
  assert.deepEqual(parseExtracted('["  spaced  ", 42, null, ""]'), ['spaced'])
})

/* ---------------- constantele + helper-ele pure (decizia (b)) ---------------- */

await check('row 03: EXTRACT_PROMPT, EXTRACT_MAX_TOKENS, pragul si throttle-ul pure', () => {
  assert.equal(memory.EXTRACT_MAX_TOKENS, 256)
  assert.equal(memory.EXTRACT_MIN_NEW_MESSAGES, 4)
  assert.equal(memory.EXTRACT_THROTTLE_MS, 60_000)
  assert.ok(memory.EXTRACT_PROMPT.includes('Extract 1 to 3 durable facts'))
  assert.ok(memory.EXTRACT_PROMPT.includes('JSON array of strings'))
  assert.equal(memory.EXTRACT_PROMPT.split('\n').length, 3)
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
  assert.equal(shared.FACTS_BLOCK_HEADER, "Known facts about the user and this project (from purr's memory, newest first):")
  assert.equal(shared.formatFactsBlock([]), '')
  assert.equal(
    shared.formatFactsBlock(['a', 'b']),
    "Known facts about the user and this project (from purr's memory, newest first):\n- a\n- b",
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