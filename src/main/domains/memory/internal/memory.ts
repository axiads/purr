/* ============================================================
   Persistent automatic memory (row 03): memory.json in the userData
   directory, written atomically (temp + rename) exactly like store.ts.
   Free of electron and of the providers (row 03 decision (b)): the file
   location is set by initMemoryDir, which main calls with
   app.getPath('userData'); unit tests point it at a temp dir. The
   module cache keeps factsForContext synchronous for the agent loop;
   loadMemory and saveMemory refresh it. A corrupt or missing file is
   an empty memory, never a crash.
   ============================================================ */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { MemoryFact } from '../../../../shared/memory'
import { selectContextFacts } from '../../../../shared/memory'
import { stripCodeFences } from '../../../lib/jsonRepair'
import { writeFileAtomic } from '../../../lib/atomicWrite'

export type { MemoryFact } from '../../../../shared/memory'

export interface MemoryFile {
  version: 1
  facts: MemoryFact[]
}

/** one file, one ceiling, shared by every scope (plan 1.3) */
export const MAX_MEMORY_FACTS = 40
export const MEMORY_FACT_MAX_CHARS = 300

export const EXTRACT_MAX_TOKENS = 256
export const EXTRACT_MIN_NEW_MESSAGES = 4
export const EXTRACT_THROTTLE_MS = 60_000

/** The extraction instruction (plan 1.3); memoryExtract.ts sends it as the system message. */
export const EXTRACT_PROMPT = [
  'Extract 1 to 3 durable facts about the user or the project from the conversation below.',
  'A fact is short, stable and useful in future sessions: preferences, names, recurring tasks,',
  'constraints. Skip anything transient. Reply with a JSON array of strings, nothing else.',
].join('\n')

let memoryDir: string | null = null
/** the synchronous cache factsForContext reads; refreshed by loadMemory/saveMemory */
let cache: MemoryFact[] | null = null
/* Writes run one after another like store.ts: two simultaneous mutations
   would use the same temp file and the second rename would fail. */
let opChain: Promise<unknown> = Promise.resolve()

/** Sets the directory holding memory.json; main calls it with app.getPath('userData'). */
export function initMemoryDir(dir: string): void {
  memoryDir = dir
  cache = null
}

function memoryPath(): string {
  if (!memoryDir) throw new Error('memory: initMemoryDir was not called')
  return join(memoryDir, 'memory.json')
}

/** The dedupe key (row 03 decision (a)): trim, lowercase, collapse whitespace. */
export function normalizeFactKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ')
}

/** Keeps only the well-formed entries of an unknown parsed file (like normalizeProjects). */
function normalizeFact(raw: unknown): MemoryFact | null {
  if (!raw || typeof raw !== 'object') return null
  const f = raw as Record<string, unknown>
  if (typeof f.id !== 'string' || !f.id) return null
  if (typeof f.scope !== 'string' || !f.scope) return null
  const fact = typeof f.fact === 'string' ? f.fact.trim().slice(0, MEMORY_FACT_MAX_CHARS) : ''
  if (!fact) return null
  const source = f.source === 'auto' ? 'auto' : 'explicit'
  const updatedAt = typeof f.updatedAt === 'number' && Number.isFinite(f.updatedAt) ? f.updatedAt : Date.now()
  return { id: f.id, fact, scope: f.scope, source, updatedAt }
}

function normalizeFile(parsed: unknown): MemoryFile {
  const src = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  const all = Array.isArray(src.facts)
    ? src.facts.map(normalizeFact).filter((f): f is MemoryFact => f !== null)
    : []
  // audit 55 zone 3 (F16): ids are unique; a hand-edited or corrupt file with
  // a repeated id keeps the newest entry of that id, in its original place
  const newest = new Map<string, MemoryFact>()
  for (const f of all) {
    const seen = newest.get(f.id)
    if (!seen || f.updatedAt > seen.updatedAt) newest.set(f.id, f)
  }
  const facts = all.filter((f) => newest.get(f.id) === f)
  return { version: 1, facts }
}

/**
 * Reads memory.json. Never throws: a missing, corrupt or uninitialized file
 * is an empty memory. Refreshes the module cache (the loop awaits this
 * before factsForContext).
 */
export async function loadMemory(): Promise<MemoryFile> {
  let parsed: unknown
  try {
    const raw = await fs.readFile(memoryPath(), 'utf8')
    parsed = JSON.parse(raw)
  } catch {
    // missing or corrupt: empty memory, the app must never die on it
    parsed = null
  }
  const file = normalizeFile(parsed)
  // row 85 (F31): the cache gets its own copies, so a caller editing the
  // returned file (addFact, removeFact) changes the cache only once its
  // write landed
  cache = file.facts.map((f) => ({ ...f }))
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
  const body = JSON.stringify({ version: 1, facts: file.facts }, null, 2)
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

/** One 40-fact ceiling per file: the oldest updatedAt go first, the rest keep their order. */
function evictOverCap(file: MemoryFile): void {
  if (file.facts.length <= MAX_MEMORY_FACTS) return
  const sorted = [...file.facts].sort((a, b) => a.updatedAt - b.updatedAt)
  // audit 55 zone 3 (F16): the victims are these exact entries (by object),
  // never every entry that happens to share a victim's id
  const evict = new Set(sorted.slice(0, file.facts.length - MAX_MEMORY_FACTS))
  for (let i = file.facts.length - 1; i >= 0; i--) {
    if (evict.has(file.facts[i])) file.facts.splice(i, 1)
  }
}

/**
 * Adds one durable fact. Trims and caps the text at 300 chars; an empty
 * fact gives null (nothing written). An entry of the same scope whose
 * normalized text (trim, lowercase, collapsed whitespace) matches is
 * REFRESHED (text + updatedAt, the id and source stay) and the call
 * returns null: no duplicate entry ever appears. Over the 40-fact ceiling
 * the oldest updatedAt entries are evicted.
 */
export async function addFact(fact: string, scope: string, source: 'explicit' | 'auto'): Promise<MemoryFact | null> {
  const text = typeof fact === 'string' ? fact.trim().slice(0, MEMORY_FACT_MAX_CHARS) : ''
  if (!text) return null
  const scoped = typeof scope === 'string' && scope.trim() ? scope.trim() : 'global'
  return serialize(async () => {
    const file = await loadMemory()
    const key = normalizeFactKey(text)
    const existing = file.facts.find((f) => f.scope === scoped && normalizeFactKey(f.fact) === key)
    if (existing) {
      // duplicate refresh: the entry stays the same entry, newer
      existing.fact = text
      existing.updatedAt = Date.now()
      await writeRaw(file)
      cache = file.facts
      return null
    }
    const entry: MemoryFact = {
      id: newFactId(file.facts),
      fact: text,
      scope: scoped,
      source: source === 'auto' ? 'auto' : 'explicit',
      updatedAt: Date.now(),
    }
    file.facts.push(entry)
    evictOverCap(file)
    await writeRaw(file)
    cache = file.facts
    return entry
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
 * each newest first, capped at ~1200 chars (shared/memory.ts). Synchronous:
 * it reads the module cache the loop refreshed with loadMemory().
 */
export function factsForContext(scope: string | null): MemoryFact[] {
  return selectContextFacts(cache ?? [], scope)
}

/* ---------------- pure extraction helpers (row 03 decision (b)) ---------------- */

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

/**
 * The extracted facts of one model reply: fences stripped, the first JSON
 * array parsed, its non-empty strings kept (trimmed). Anything else -
 * invalid JSON, no array, non-string items - is [], never a throw (M8).
 */
export function parseExtracted(text: string): string[] {
  if (typeof text !== 'string' || !text.trim()) return []
  try {
    const cleaned = stripCodeFences(text)
    const raw = extractFirstJsonArray(cleaned)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim())
  } catch {
    return []
  }
}