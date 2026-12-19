/* ============================================================
   Persistent automatic memory (row 88, memory v2): memory.json in
   the userData directory, written atomically (temp + rename)
   exactly like store.ts. Free of electron and of the providers: the
   file location is set by initMemoryDir, which main calls with
   app.getPath('userData'); unit tests point it at a temp dir. The
   module cache keeps factsForScope synchronous for the agent loop;
   loadMemory and saveMemory refresh it. A corrupt or missing file is
   an empty memory, never a crash. A version 1 file migrates once to
   version 2 (backup memory.v1.json first, explicit facts kept, auto
   facts dropped).
   ============================================================ */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { MemoryFact, MemoryTarget } from '../../../../shared/memory'
import { MEMORY_BUDGETS, MEMORY_MAX_ENTRIES } from '../../../../shared/memory'
import { stripCodeFences } from '../../../lib/jsonRepair'
import { writeFileAtomic } from '../../../lib/atomicWrite'

export type { MemoryFact, MemoryTarget } from '../../../../shared/memory'

export interface MemoryFile {
  version: 2
  facts: MemoryFact[]
}

export const MEMORY_FACT_MAX_CHARS = 300

export const EXTRACT_MAX_TOKENS = 256
export const EXTRACT_MIN_NEW_MESSAGES = 4
export const EXTRACT_THROTTLE_MS = 60_000

/** The extraction instruction (row 88, verbatim); memoryExtract.ts sends it
    as the system message. Add-only and grounded: every fact must point to a
    user line (U1, U2, ...) of this very request. */
export const EXTRACT_PROMPT = [
  'Review the conversation below. Save to memory only facts that apply to EVERY future session regardless of task: who the user is, how they want answers, stable facts about their environment, standing conventions.',
  'Never save what this task produced (a page, a design, a text, code), the business, person or name it was made for, task progress or finished work. Wrong: "User needs a landing page for a laser cutting company", "User works on SVG cat illustrations". Right: "User writes in Romanian", "User prefers strict typing in PHP".',
  'Each fact must come from a user line (U1, U2, ...) you can point to; A lines are the assistant\'s own shortened replies, context only.',
  'Skip facts already in the Current memory block. Most conversations have nothing to save: then reply [].',
  'Reply with a JSON array and nothing else: {"target":"user"|"notes","fact":"...","from":"U<n>"}. At most 3 items.',
].join('\n')

/** The grounded-add cap per run (row 88): a bad reply can never fill a store
    in one extraction. */
export const EXTRACT_MAX_OPS = 3
/** The Current memory block sent to the background pass: id<TAB>fact lines,
    capped so a full memory stays inside a small model's context. */
export const MEMORY_BLOCK_MAX_CHARS = 4000

let memoryDir: string | null = null
/** the synchronous cache factsForScope reads; refreshed by loadMemory/saveMemory */
let cache: MemoryFact[] | null = null
/* Writes run one after another like store.ts: two simultaneous mutations
   would use the same temp file and the second rename would fail. */
let opChain: Promise<unknown> = Promise.resolve()

/** Sets the directory holding memory.json; main calls it with app.getPath('userData'). */
export function initMemoryDir(dir: string): void {
  memoryDir = dir
  cache = null
  migration = null
  migrated = false
  v1Seen = false
}

/* Row 88 review: the v1 -> v2 migration runs once per directory. Callers
   that read the v1 file at the same time share one migration (a second one
   could write its stale result over a fact addFact wrote in between), and a
   caller holding a stale v1 read after the migration landed re-reads the
   disk instead of migrating again. */
let migration: Promise<MemoryFile> | null = null
let migrated = false
/* A version 1 file was read this session and its migration has not landed:
   a version-2 write from here would drop the auto facts, so writeRaw checks
   the backup is on disk first (the memory v2 design sec 1: a failed backup leaves
   memory.json as it is - the guarantee must hold for the writes that follow
   a failed migration too, not only for the migration itself). */
let v1Seen = false

function memoryPath(): string {
  if (!memoryDir) throw new Error('memory: initMemoryDir was not called')
  return join(memoryDir, 'memory.json')
}

/**
 * Row 89: the migration backup of the v1 -> v2 update (row 88). Settings shows
 * one line pointing at it while it exists and has not been dismissed. Returns
 * the full path and whether the copy is on disk; never throws.
 */
export async function memoryV1Backup(): Promise<{ exists: boolean; path: string }> {
  if (!memoryDir) return { exists: false, path: '' }
  const path = join(memoryDir, 'memory.v1.json')
  try {
    await fs.access(path)
    return { exists: true, path }
  } catch {
    return { exists: false, path }
  }
}

/** The dedupe key (row 03 decision (a), kept by row 88): trim, lowercase,
    collapse whitespace. Dedupe is per target and scope; fuzzy dedupe is not
    added: the budget plus consolidation by the model does that work. */
export function normalizeFactKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ')
}

/** Keeps only the well-formed entries of an unknown parsed file (like normalizeProjects).
    A missing or unknown target reads as 'notes'. */
function normalizeFact(raw: unknown): MemoryFact | null {
  if (!raw || typeof raw !== 'object') return null
  const f = raw as Record<string, unknown>
  if (typeof f.id !== 'string' || !f.id) return null
  if (typeof f.scope !== 'string' || !f.scope) return null
  const fact = typeof f.fact === 'string' ? f.fact.trim().slice(0, MEMORY_FACT_MAX_CHARS) : ''
  if (!fact) return null
  const target: MemoryTarget = f.target === 'user' ? 'user' : 'notes'
  const source = f.source === 'auto' ? 'auto' : 'explicit'
  const updatedAt = typeof f.updatedAt === 'number' && Number.isFinite(f.updatedAt) ? f.updatedAt : Date.now()
  return { id: f.id, fact, scope: f.scope, target, source, updatedAt }
}

/** audit 55 zone 3 (F16): ids are unique; a hand-edited or corrupt file with
    a repeated id keeps the newest entry of that id, in its original place. */
function uniqueIds(facts: MemoryFact[]): MemoryFact[] {
  const newest = new Map<string, MemoryFact>()
  for (const f of facts) {
    const seen = newest.get(f.id)
    if (!seen || f.updatedAt > seen.updatedAt) newest.set(f.id, f)
  }
  return facts.filter((f) => newest.get(f.id) === f)
}

function normalizeFile(parsed: unknown): MemoryFile {
  const src = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  const all = Array.isArray(src.facts)
    ? src.facts.map(normalizeFact).filter((f): f is MemoryFact => f !== null)
    : []
  return { version: 2, facts: uniqueIds(all) }
}

/** Row 88 migration v1 -> v2: keep every explicit fact ('user' when its scope
    was global, else 'notes'), drop every auto fact (they come from the
    extractor that caused the leak; the backup keeps them), write version 2.
    Migrated facts may exceed a budget: explicit facts are never dropped. */
function migrateV1Facts(parsed: unknown): MemoryFact[] {
  const src = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  const all = Array.isArray(src.facts) ? src.facts : []
  const kept: MemoryFact[] = []
  for (const raw of all) {
    if (!raw || typeof raw !== 'object') continue
    const f = raw as Record<string, unknown>
    if (f.source === 'auto') continue // dropped: the backup keeps them
    const norm = normalizeFact(raw)
    if (!norm) continue
    kept.push({ ...norm, target: norm.scope === 'global' ? 'user' : 'notes' })
  }
  return uniqueIds(kept)
}

/**
 * Reads memory.json. Never throws: a missing, corrupt or uninitialized file
 * is an empty memory. A version 1 file migrates once (byte-identical backup
 * in memory.v1.json first); a second load does not migrate again. Refreshes
 * the module cache (the loop awaits this before factsForScope).
 */
export async function loadMemory(): Promise<MemoryFile> {
  let raw: string | null = null
  try {
    raw = await fs.readFile(memoryPath(), 'utf8')
  } catch {
    // missing: empty memory, the app must never die on it
    raw = null
  }
  if (raw === null) {
    v1Seen = false
    cache = []
    return { version: 2, facts: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // corrupt: the empty-memory case, never a crash
    parsed = null
  }
  const version = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)['version'] : undefined
  if (version === 1) {
    v1Seen = true
    // a stale v1 read: the migration already landed, the disk holds v2
    if (migrated) return loadMemory()
    if (!migration) {
      const v1Raw = raw
      migration = migrateV1File(v1Raw, parsed).finally(() => { migration = null })
    }
    return migration
  }
  if (version === 2) {
    v1Seen = false
    const file = normalizeFile(parsed)
    // row 85 (F31): the cache gets its own copies, so a caller editing the
    // returned file (addFact, removeFact) changes the cache only once its
    // write landed
    cache = file.facts.map((f) => ({ ...f }))
    return file
  }
  // no version or an unknown one: the empty-memory case (unchanged rule)
  v1Seen = false
  cache = []
  return { version: 2, facts: [] }
}

/**
 * The v1 -> v2 migration (row 88): the backup memory.v1.json is written
 * first, byte-identical; only once it is on disk does memory.json become
 * version 2. A failed backup (or a failed write) leaves memory.json as it
 * is: the session gets the migrated facts from the cache and the next load
 * tries again, so the dropped auto facts are never lost without their copy.
 * A write that follows the failed migration is held by writeRaw's backup
 * check: it fails instead of rewriting the v1 file without its copy.
 * Never throws.
 */
async function migrateV1File(raw: string, parsed: unknown): Promise<MemoryFile> {
  const facts = migrateV1Facts(parsed)
  const file: MemoryFile = { version: 2, facts }
  try {
    await writeFileAtomic(join(memoryDir as string, 'memory.v1.json'), raw)
    await writeRaw(file)
    migrated = true
  } catch {
    // no backup, no rewrite: memory.json stays version 1 for the next try
  }
  cache = facts.map((f) => ({ ...f }))
  return file
}

function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const result = opChain.then(fn, fn)
  opChain = result.then(() => undefined, () => undefined)
  return result
}

/** The raw atomic write (temp + rename), like store.ts; callers serialize around it. */
async function writeRaw(file: MemoryFile): Promise<void> {
  const file_ = memoryPath()
  // the memory v2 design sec 1: a version-2 write drops the auto facts. While a v1
  // file stands whose migration has not landed, the write may only proceed
  // with the backup on disk as a file; without it the write fails (a failed
  // write is the established memory-failure path, audit 55 F31), and the v1
  // file - auto facts and all - stays for the next migration try.
  if (file.version === 2 && v1Seen) {
    const backupIsFile = await fs.stat(join(memoryDir as string, 'memory.v1.json'))
      .then((s) => s.isFile(), () => false)
    if (!backupIsFile) throw new Error('memory: the v1 backup is not on disk; refusing to write version 2 without it')
  }
  const body = JSON.stringify({ version: file.version, facts: file.facts }, null, 2)
  await fs.mkdir(join(file_, '..'), { recursive: true })
  // audit 55 zone 3 (F14b/c): fsync before the rename, temp removed on failure
  await writeFileAtomic(file_, body)
}

/** Audit 55 zone 3 (F12): resolves once every queued memory write has landed. */
export function pendingMemoryWrites(): Promise<void> {
  return opChain.then(() => undefined)
}

/** Persists a whole memory file (atomic); refreshes the cache. */
export async function saveMemory(f: MemoryFile): Promise<void> {
  return serialize(async () => {
    // row 85 (F31): the cache mirrors the disk; a failed write keeps the
    // facts the file still holds (the caller receives the error)
    await writeRaw(f)
    cache = f.facts
  })
}

function newFactId(existing: MemoryFact[]): string {
  for (;;) {
    const id = `mem-${randomUUID().slice(0, 8)}`
    if (!existing.some((f) => f.id === id)) return id
  }
}

/** One (target, scope) store: the facts whose budget addFact measures. */
function storeOf(file: MemoryFile, target: MemoryTarget, scope: string): MemoryFact[] {
  return file.facts.filter((f) => f.target === target && f.scope === scope)
}

export interface BudgetRefusal {
  target: MemoryTarget
  scope: string
  used: number
  budget: number
  /** the store's entries, so the model can shorten or remove them */
  entries: { id: string; fact: string }[]
}

export type AddFactStatus = 'added' | 'duplicate' | 'refused' | 'ignored'

export interface AddFactOutcome {
  status: AddFactStatus
  /** the written or refreshed entry ('added' / 'duplicate'), else null */
  fact: MemoryFact | null
  /** the store's state when the budget refused the add, else null */
  refusal: BudgetRefusal | null
}

/**
 * Adds one durable fact (row 88). Trims and caps the text at 300 chars; an
 * empty fact gives status 'ignored' (nothing written). A 'user' target always
 * lands in scope 'global' (who the user is does not change per project). An
 * entry of the same target and scope whose normalized text matches is
 * REFRESHED (status 'duplicate': text + updatedAt, the id and source stay).
 * A full budget REFUSES the add (status 'refused', no eviction): the refusal
 * carries the store's entries with ids and the fill. The budget binds the
 * refresh too (2026-12-18): a duplicate whose longer text would grow the
 * store past its budget is refused like an add. MEMORY_MAX_ENTRIES is a
 * safety ceiling only; the budgets bind first.
 */
export async function addFact(
  fact: string,
  target: MemoryTarget,
  scope: string,
  source: 'explicit' | 'auto',
): Promise<AddFactOutcome> {
  const text = typeof fact === 'string' ? fact.trim().slice(0, MEMORY_FACT_MAX_CHARS) : ''
  if (!text) return { status: 'ignored', fact: null, refusal: null }
  const tgt: MemoryTarget = target === 'user' ? 'user' : 'notes'
  const scoped = tgt === 'user' ? 'global' : typeof scope === 'string' && scope.trim() ? scope.trim() : 'global'
  const budget = MEMORY_BUDGETS[tgt]
  return serialize(async () => {
    const file = await loadMemory()
    const store = storeOf(file, tgt, scoped)
    const key = normalizeFactKey(text)
    const existing = store.find((f) => normalizeFactKey(f.fact) === key)
    if (existing) {
      // duplicate refresh: the entry stays the same entry, newer. 2026-12-18:
      // the budget binds the refresh too - a duplicate differs by whitespace
      // (the cap being 300 chars), so a longer raw text that would grow the
      // store past its budget is refused like an add, the old text stays; a
      // shrinking or fitting refresh is not bound by the over-budget state a
      // migration can leave behind
      const used = store.reduce((sum, f) => sum + f.fact.length, 0)
      if (used - existing.fact.length + text.length > budget && text.length > existing.fact.length) {
        return {
          status: 'refused',
          fact: null,
          refusal: {
            target: tgt,
            scope: scoped,
            used,
            budget,
            entries: store.map((f) => ({ id: f.id, fact: f.fact })),
          },
        }
      }
      existing.fact = text
      existing.updatedAt = Date.now()
      await writeRaw(file)
      cache = file.facts
      return { status: 'duplicate', fact: { ...existing }, refusal: null }
    }
    const used = store.reduce((sum, f) => sum + f.fact.length, 0)
    if (used + text.length > budget || file.facts.length >= MEMORY_MAX_ENTRIES) {
      return {
        status: 'refused',
        fact: null,
        refusal: {
          target: tgt,
          scope: scoped,
          used,
          budget,
          entries: store.map((f) => ({ id: f.id, fact: f.fact })),
        },
      }
    }
    const entry: MemoryFact = {
      id: newFactId(file.facts),
      fact: text,
      scope: scoped,
      target: tgt,
      source: source === 'auto' ? 'auto' : 'explicit',
      updatedAt: Date.now(),
    }
    file.facts.push(entry)
    await writeRaw(file)
    cache = file.facts
    return { status: 'added', fact: entry, refusal: null }
  })
}

export interface UpdateFactOutcome {
  status: 'updated' | 'unknown-id' | 'refused'
  /** the store state when the budget refused the edit, else null */
  refusal: BudgetRefusal | null
}

/**
 * 2026-12-17: Replaces the text of the fact with the exact id (id, target and
 * scope stay, updatedAt refreshes). 2026-12-18: the budget binds the edit -
 * a text that would grow the store past its budget is refused (the old text
 * stays) and carries the store state; 'unknown-id' when no entry has the id
 * or the text is empty (nothing written, as before).
 */
export async function updateFact(id: string, fact: string): Promise<UpdateFactOutcome> {
  const text = typeof fact === 'string' ? fact.trim().slice(0, MEMORY_FACT_MAX_CHARS) : ''
  if (!text) return { status: 'unknown-id', refusal: null }
  return serialize(async () => {
    const file = await loadMemory()
    const entry = file.facts.find((f) => f.id === id)
    if (!entry) return { status: 'unknown-id', refusal: null }
    // 2026-12-18: the budget binds the edit - a text that would grow the
    // store past its budget is refused, the old text stays; a shrinking or
    // fitting edit is not bound by an over-budget state a migration leaves
    const store = file.facts.filter((f) => f.target === entry.target && f.scope === entry.scope)
    const used = store.reduce((sum, f) => sum + f.fact.length, 0)
    const budget = MEMORY_BUDGETS[entry.target]
    if (used - entry.fact.length + text.length > budget && text.length > entry.fact.length) {
      return {
        status: 'refused',
        refusal: {
          target: entry.target,
          scope: entry.scope,
          used,
          budget,
          entries: store.map((f) => ({ id: f.id, fact: f.fact })),
        },
      }
    }
    entry.fact = text
    entry.updatedAt = Date.now()
    await writeRaw(file)
    cache = file.facts
    return { status: 'updated', refusal: null }
  })
}

/** Removes the fact with the exact id; false when no entry has it. */
export async function removeFact(id: string): Promise<boolean> {
  if (typeof id !== 'string' || !id) return false
  return serialize(async () => {
    const file = await loadMemory()
    const idx = file.facts.findIndex((f) => f.id === id)
    if (idx === -1) return false
    file.facts.splice(idx, 1)
    await writeRaw(file)
    cache = file.facts
    return true
  })
}

/**
 * undefined/null = every fact, 'global' = the global ones only, a project
 * id = global + that project (the set the session's context sees).
 */
export async function listFacts(scope?: string | null): Promise<MemoryFact[]> {
  const file = await loadMemory()
  if (scope === undefined || scope === null) return [...file.facts]
  if (scope === 'global') return file.facts.filter((f) => f.scope === 'global')
  return file.facts.filter((f) => f.scope === 'global' || f.scope === scope)
}

/**
 * The facts for the agent prompt: global first, then the session's project,
 * uncapped (formatMemoryBlocks in shared/memory.ts orders them newest first
 * and applies the budgets). Synchronous: it reads the module cache the loop
 * refreshed with loadMemory().
 */
export function factsForScope(scope: string | null): MemoryFact[] {
  const all = cache ?? []
  if (scope && scope !== 'global') return all.filter((f) => f.scope === 'global' || f.scope === scope)
  return all.filter((f) => f.scope === 'global')
}

/* ---------------- pure extraction helpers (row 88) ---------------- */

/* The conversation cap for one extraction request: a very long session must
   not overflow the local model's context. The newest messages win. */
export const CONVERSATION_MAX_CHARS = 12_000

/* 2026-12-18 (the laser-design leak): an agent reply carries the work of one
   task (a whole page, a design, its business name); sent whole, the curator
   saved it as a fact about the user. The curator gets only the start of each
   agent reply, as context for the user lines. */
export const AGENT_LINE_MAX_CHARS = 200

/** "U1: ... / A1: ..." lines (row 88): numbered so every grounded add can
    point to the user line it comes from; agent replies shortened, oldest
    whole lines dropped when over the cap. */
export function buildConversation(messages: { role?: unknown; text?: unknown }[]): string {
  const lines = messages.map((m) => {
    const isUser = m.role === 'user'
    let text = typeof m.text === 'string' ? m.text.replace(/\s+/g, ' ').trim() : ''
    if (!isUser && text.length > AGENT_LINE_MAX_CHARS) text = `${text.slice(0, AGENT_LINE_MAX_CHARS)}...`
    return { isUser, text }
  })
  let u = 0
  let a = 0
  const numbered = lines.map((l) => {
    const label = l.isUser ? `U${++u}` : `A${++a}`
    return `${label}: ${l.text}`
  })
  let text = numbered.join('\n')
  if (text.length > CONVERSATION_MAX_CHARS) {
    const kept = numbered.slice()
    let joined = text
    while (joined.length > CONVERSATION_MAX_CHARS && kept.length > 1) {
      kept.shift()
      joined = kept.join('\n')
    }
    text = joined
  }
  return text
}

/** At least 4 new messages since the last extraction for the session. */
export function meetsExtractThreshold(lastCount: number, count: number): boolean {
  return count - lastCount >= EXTRACT_MIN_NEW_MESSAGES
}

/** At most one extraction per session per 60 s; undefined = never extracted. */
export function extractThrottleAllows(lastAt: number | undefined, now: number): boolean {
  return lastAt === undefined || now - lastAt >= EXTRACT_THROTTLE_MS
}

/**
 * First balanced JSON array in the text, string- and escape-aware (the same
 * discipline as jsonRepair's object extractor). Returns null when there is
 * none or the brackets never balance.
 */
function extractFirstJsonArray(text: string): string | null {
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') {
      inStr = true
      continue
    }
    if (c === '[') {
      if (depth === 0) start = i
      depth++
    } else if (c === ']') {
      depth--
      if (depth === 0 && start >= 0) return text.slice(start, i + 1)
      if (depth < 0) return null
    }
  }
  return null
}

/** One grounded add (row 88): what the background pass may write. */
export interface GroundedFact {
  target: MemoryTarget
  fact: string
}

/**
 * The grounded adds of one model reply (row 88): fences stripped, the first
 * JSON array parsed, each item kept only when it is a well-formed add
 * (target user|notes, a non-empty fact) whose `from` names a user line of
 * THIS request (U1, U2, ... as they appear in the conversation). An A line,
 * a missing or invented index is dropped - enforced in code, not left to the
 * model. update and delete from the background are ignored: this parses the
 * add-only reply shape. At most EXTRACT_MAX_OPS items. Anything else -
 * invalid JSON, no array, malformed items - is [], never a throw (M8).
 */
export function parseOps(text: string, conversation: string): GroundedFact[] {
  if (typeof text !== 'string' || !text.trim()) return []
  const validU = new Set<number>()
  const re = /^U(\d+):/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(typeof conversation === 'string' ? conversation : '')) !== null) {
    validU.add(Number(m[1]))
  }
  const out: GroundedFact[] = []
  try {
    const cleaned = stripCodeFences(text)
    const raw = extractFirstJsonArray(cleaned)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    for (const item of parsed) {
      if (out.length >= EXTRACT_MAX_OPS) break
      if (!item || typeof item !== 'object') continue
      const o = item as Record<string, unknown>
      const target = o['target']
      if (target !== 'user' && target !== 'notes') continue
      const fact = typeof o['fact'] === 'string' ? o['fact'].trim().slice(0, MEMORY_FACT_MAX_CHARS) : ''
      if (!fact) continue
      const from = typeof o['from'] === 'string' ? o['from'].trim() : ''
      const fm = /^U(\d+)$/.exec(from)
      if (!fm || !validU.has(Number(fm[1]))) continue
      out.push({ target, fact })
    }
    return out
  } catch {
    return []
  }
}

/**
 * The Current memory block of the background request: one 'id<TAB>fact'
 * line per fact, capped at MEMORY_BLOCK_MAX_CHARS so a full memory stays
 * inside a small model's context; an empty memory says (none) so the model
 * knows the block is real and empty.
 */
export function formatMemoryBlock(facts: MemoryFact[]): string {
  const header = 'Current memory (id<TAB>fact):'
  if (facts.length === 0) return `${header} (none)`
  const lines: string[] = []
  let used = header.length
  for (const f of facts) {
    const line = `${f.id}\t${f.fact}`
    if (lines.length > 0 && used + 1 + line.length > MEMORY_BLOCK_MAX_CHARS) break
    lines.push(line)
    used += 1 + line.length
  }
  return [header, ...lines].join('\n')
}

/**
 * Applies the grounded adds in order (row 88): a 'user' fact lands in
 * 'global', a 'notes' fact in the session's scope; a full budget refuses the
 * add silently (nothing written, it counts for nothing). Returns how many
 * adds landed. update and delete do not exist here any more: consolidation
 * is the agent's job or the user's (Settings).
 */
export async function applyOps(grounds: GroundedFact[], scope: string): Promise<number> {
  let applied = 0
  for (const g of grounds) {
    const targetScope = g.target === 'user' ? 'global' : scope
    const res = await addFact(g.fact, g.target, targetScope, 'auto')
    if (res.status === 'added') applied++
  }
  return applied
}