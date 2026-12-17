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

/** The extraction instruction (plan 1.3, curator 2026-12-17); memoryExtract.ts
    sends it as the system message. The model manages the memory it is shown,
    not just what it adds: update replaces an existing fact, delete removes
    one the conversation shows obsolete. */
export const EXTRACT_PROMPT = [
  'Extract durable facts about the user or the project from the conversation below, using the Current memory block to manage what already exists.',
  'A fact is short, stable and useful in future sessions: preferences, names, recurring tasks, constraints. Skip anything transient.',
  'Reply with a JSON array of operations and nothing else: {"op":"add","fact":"..."} for a new fact, {"op":"update","id":"...","fact":"..."} to replace an existing fact, {"op":"delete","id":"..."} for one the conversation shows obsolete or contradicted.',
  'Only ids present in the Current memory block may appear in update or delete, never one marked [user] (the user saved it; leave it as it is). At most 5 operations.',
].join('\n')

/** The curator's operation cap per run (2026-12-17): a bad reply can never
    rewrite the whole memory in one extraction. */
export const EXTRACT_MAX_OPS = 5
/** The Current memory block sent to the curator: id<TAB>fact lines, capped so
    a full 40-fact memory stays inside a small model's context. */
export const MEMORY_BLOCK_MAX_CHARS = 4000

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

/**
 * 2026-12-17: Replaces the text of the fact with the exact id (id and scope
 * stay, updatedAt refreshes); false when no entry has the id or the text is
 * empty (nothing written).
 */
export async function updateFact(id: string, fact: string): Promise<boolean> {
  const text = typeof fact === 'string' ? fact.trim().slice(0, MEMORY_FACT_MAX_CHARS) : ''
  if (!text) return false
  return serialize(async () => {
    const file = await loadMemory()
    const entry = file.facts.find((f) => f.id === id)
    if (!entry) return false
    entry.fact = text
    entry.updatedAt = Date.now()
    await writeRaw(file)
    cache = file.facts
    return true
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

/** One curator operation (2026-12-17): add a fact, replace an existing one
    by id, or delete one by id. */
export interface MemoryOp {
  op: 'add' | 'update' | 'delete'
  id?: string
  fact?: string
}

/**
 * The operations of one model reply (curator, 2026-12-17): fences stripped,
 * the first JSON array parsed, each item turned into an operation - a plain
 * string is an add (the old shape, kept working), an object must carry a
 * known op with its fields (add: fact; update: id + fact; delete: id).
 * When allowedIds is given, update/delete ids outside it are dropped: the
 * model can only manage the facts it was shown. At most EXTRACT_MAX_OPS
 * operations. Anything else - invalid JSON, no array, malformed items - is
 * [], never a throw (M8).
 */
export function parseOps(text: string, allowedIds?: string[]): MemoryOp[] {
  if (typeof text !== 'string' || !text.trim()) return []
  const out: MemoryOp[] = []
  try {
    const cleaned = stripCodeFences(text)
    const raw = extractFirstJsonArray(cleaned)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const allowed = allowedIds === undefined ? null : new Set(allowedIds)
    for (const item of parsed) {
      if (out.length >= EXTRACT_MAX_OPS) break
      if (typeof item === 'string') {
        const fact = item.trim()
        if (fact) out.push({ op: 'add', fact })
        continue
      }
      if (!item || typeof item !== 'object') continue
      const o = item as Record<string, unknown>
      const op = o['op']
      const id = typeof o['id'] === 'string' ? o['id'].trim() : ''
      const fact = typeof o['fact'] === 'string' ? o['fact'].trim() : ''
      if (op === 'add') {
        if (fact) out.push({ op: 'add', fact })
      } else if (op === 'update') {
        if (fact && id && (!allowed || allowed.has(id))) out.push({ op: 'update', id, fact })
      } else if (op === 'delete') {
        if (id && (!allowed || allowed.has(id))) out.push({ op: 'delete', id })
      }
    }
    return out
  } catch {
    return []
  }
}

/**
 * The Current memory block of the curator request (2026-12-17): one
 * 'id<TAB>fact' line per fact, capped at MEMORY_BLOCK_MAX_CHARS so a full
 * memory stays inside a small model's context; an empty memory says (none)
 * so the model knows the block is real and empty.
 */
export function formatMemoryBlock(facts: MemoryFact[]): string {
  const header = 'Current memory (id<TAB>fact):'
  if (facts.length === 0) return `${header} (none)`
  const lines: string[] = []
  let used = header.length
  for (const f of facts) {
    // a fact the user saved explicitly is shown (so the curator does not add
    // it again) but marked: the curator may only update or delete auto facts
    const line = f.source === 'auto' ? `${f.id}\t${f.fact}` : `${f.id}\t[user] ${f.fact}`
    if (lines.length > 0 && used + 1 + line.length > MEMORY_BLOCK_MAX_CHARS) break
    lines.push(line)
    used += 1 + line.length
  }
  return [header, ...lines].join('\n')
}

/** The ids the curator may update or delete (owner 2026-12-18): only the
    facts it saved itself (source auto); what the user saved explicitly is
    never changed by the background extraction. */
export function curatorEditableIds(facts: MemoryFact[]): string[] {
  return facts.filter((f) => f.source === 'auto').map((f) => f.id)
}

/**
 * Applies the curator's operations in order (2026-12-17): add writes a new
 * fact (source auto), update replaces one by id, delete removes one; an
 * operation the store refuses (unknown id) counts for nothing. Returns how
 * many operations landed. Owner 2026-12-18: update and delete touch only an
 * auto fact, read from the store right before the write (an explicit fact
 * is skipped even when its id got past parseOps).
 */
export async function applyOps(ops: MemoryOp[], scope: string): Promise<number> {
  let applied = 0
  const isAuto = async (id: string): Promise<boolean> =>
    (await loadMemory()).facts.some((f) => f.id === id && f.source === 'auto')
  for (const op of ops) {
    if (op.op === 'add' && op.fact) {
      if (await addFact(op.fact, scope, 'auto')) applied++
    } else if (op.op === 'update' && op.id && op.fact) {
      if (await isAuto(op.id) && await updateFact(op.id, op.fact)) applied++
    } else if (op.op === 'delete' && op.id) {
      if (await isAuto(op.id) && await removeFact(op.id)) applied++
    }
  }
  return applied
}