/* Refactor C2: the skills tools and the memory tools, moved verbatim from tools.ts. */
import { join } from 'node:path'
import { addFact, listFacts, normalizeFactKey, removeFact, updateFact, type BudgetRefusal, type MemoryTarget } from '../../../memory/index'
import { MEMORY_BUDGETS, formatFill } from '../../../../../shared/memory'
import { type ContainmentContext } from '../../../safety/index'
import { listSkillFiles, readSkillBody, readSkillFileText, resolveSkillFilePath, type SkillMeta } from '../../../extensions/pure'
import { type ToolResult } from './common'

/* ---------------- row 25: the skills tools ---------------- */
/* use_skill and read_skill_file (plan §3): every mode, not destructive, no
   confirmation. The skill must be one the run discovered (ctx.skills, the
   list discoverSkills built for this session's project and Settings);
   an unknown name is an error observation. Bodies load only through
   use_skill (decision 1.5); scripts run only through run_shell with its
   confirmation - read_skill_file reads text files inside the skill folder,
   contained and capped. */

function findSkill(ctx: ContainmentContext, name: unknown): SkillMeta {
  const n = typeof name === 'string' ? name.trim() : ''
  if (!n) throw new Error('Missing or invalid argument "name"')
  const skills = ctx.skills ?? []
  // 2026-12-19: skill names are lowercase by the format rule, but the model
  // writes what it read in the prompt ('PDF', 'Pdf-Tools'); an exact miss
  // falls back to a case-insensitive match instead of a dead-end error
  let skill = skills.find((s) => s.name === n && s.enabled)
  if (!skill) {
    const lower = n.toLowerCase()
    skill = skills.find((s) => s.enabled && s.name === lower)
  }
  if (!skill) throw new Error(`Unknown or disabled skill "${n.slice(0, 64)}"; the Skills list in the system prompt names the ones available`)
  return skill
}

export async function useSkill(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const skill = findSkill(ctx, args['name'])
  const body = await readSkillBody(skill.dir)
  const files = await listSkillFiles(skill.dir)
  const lines = [
    `Skill ${skill.name} (${skill.scope}) body:`,
    body.trim().length > 0 ? body : '(the SKILL.md has an empty body)',
    `Files in the skill folder (${files.length}):`,
    ...(files.length > 0 ? files.map((f) => `${f.path}\t${f.size} bytes`) : ['(none besides SKILL.md)']),
    'Read another file with read_skill_file; run a script only through run_shell (the user confirms it).',
  ]
  return { ok: true, observation: lines.join('\n') }
}

export async function readSkillFile(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const skill = findSkill(ctx, args['name'])
  const abs = await resolveSkillFilePath(skill.dir, args['path'])
  const text = await readSkillFileText(abs)
  return { ok: true, observation: `Content of ${skill.name}/${args['path'] === undefined ? '?' : String(args['path']).trim()}:\n${text}` }
}

/* ---------------- row 03: memory tools ---------------- */
/* None of the tools takes or returns a file path (plan 1.4): remember_fact
   writes one durable fact through memory.ts (or replaces one by id, 2026-12-17),
   forget_fact removes one (by id or by normalized substring, 2026-12-17),
   list_facts shows what exists, ids included (2026-12-17). Every refusal is
   an error observation; nothing is written when the call is refused. */

/* 2026-12-17: an explicit forget guards the session against the background
   extraction: the conversation that asked for the deletion is full of the
   facts the user just deleted, and re-extracting it would resurrect them
   (the screenshot defect). remember_fact - an explicit write - lifts the
   guard again. Per app session, like the maps in memoryExtract.ts. */
const forgetGuarded = new Set<string>()

/** forget_fact's orFact substring limits (see forgetFact) */
const FORGET_MIN_SUBSTRING = 4
const FORGET_MAX_SUBSTRING_MATCHES = 3

export function isForgetSession(sessionId: string | undefined): boolean {
  return typeof sessionId === 'string' && sessionId !== '' && forgetGuarded.has(sessionId)
}

export function markForgetSession(sessionId: string | undefined): void {
  if (typeof sessionId === 'string' && sessionId !== '') forgetGuarded.add(sessionId)
}

export function clearForgetSession(sessionId: string | undefined): void {
  if (typeof sessionId === 'string') forgetGuarded.delete(sessionId)
}

/** 2026-12-17: the read-only listing - every fact the session can see, with
    the ids remember_fact (update) and forget_fact (remove) work against.
    Row 88: each line carries the target and the scope, and one fill line
    per (target, scope) store follows the list. */
export async function listFactsTool(ctx: ContainmentContext, _args: Record<string, unknown>): Promise<ToolResult> {
  const facts = await listFacts(ctx.projectId ?? 'global')
  if (facts.length === 0) {
    return { ok: true, observation: 'The memory is empty: no facts to list. remember_fact adds one.' }
  }
  const lines = facts.map((f) => `${f.id}  [${f.target}, ${f.scope === 'global' ? 'global' : 'project'}]  (${f.source})  ${f.fact}`)
  // one fill line per store, in a stable order: user first, then notes by scope
  const stores = new Map<string, { target: MemoryTarget; scope: string; used: number }>()
  for (const f of facts) {
    const key = `${f.target}|${f.scope}`
    const store = stores.get(key)
    if (store) store.used += f.fact.length
    else stores.set(key, { target: f.target, scope: f.scope, used: f.fact.length })
  }
  const ordered = [...stores.values()].sort((a, b) =>
    a.target === b.target ? a.scope.localeCompare(b.scope) : a.target === 'user' ? -1 : 1)
  const fillLines = ordered.map((s) => {
    const budget = MEMORY_BUDGETS[s.target]
    return `${s.target} (${s.scope === 'global' ? 'global' : 'project'}): ${formatFill(s.used, budget)}`
  })
  return {
    ok: true,
    observation: `Memory facts (${facts.length}):\n${lines.join('\n')}\nStore fills:\n${fillLines.join('\n')}\nRemove one with forget_fact {"id": ...} (or {"orFact": ...} for every fact containing a text); replace one with remember_fact {"id": ..., "fact": ...}.`,
  }
}

/** The error observation of a budget refusal (row 88): the store's fill and
    its entries, so the model can shorten or remove them and retry. Both a
    refused add and a refused edit (2026-12-18) use it. */
function refusalError(r: BudgetRefusal): string {
  const scopeLabel = r.scope === 'global' ? 'global' : 'project'
  const entryLines = r.entries.map((e) => `${e.id}\t${e.fact}`).join('\n')
  return `Memory "${r.target}" (${scopeLabel}) is full: ${r.used}/${r.budget} chars. Shorten or remove entries first, then retry:\n${entryLines}`
}

export async function rememberFact(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const fact = typeof args['fact'] === 'string' ? (args['fact'] as string).trim() : ''
  if (!fact) throw new Error('Missing or invalid argument "fact"')
  // 2026-12-17: an id turns the call into an update - the fact with that id
  // gets its text replaced in place (id and scope stay, updatedAt refreshes)
  const id = typeof args['id'] === 'string' ? (args['id'] as string).trim() : ''
  if (id) {
    const res = await updateFact(id, fact)
    if (res.status === 'unknown-id') {
      throw new Error(`Unknown memory id "${id.slice(0, 80)}": no fact with that id; list_facts shows the existing ones`)
    }
    if (res.status === 'refused' && res.refusal) {
      // 2026-12-18: the budget binds the edit too - the same error observation
      // as a refused add, so the model shortens the text or removes entries
      throw new Error(refusalError(res.refusal))
    }
    clearForgetSession(ctx.sessionId)
    return { ok: true, observation: `Updated memory fact ${id}: ${fact}` }
  }
  // row 88: a new fact needs its target - 'user' (who the user is, always
  // global) or 'notes' (environment, conventions, tool quirks).
  const rawTarget = typeof args['target'] === 'string' ? (args['target'] as string).trim() : ''
  if (rawTarget !== 'user' && rawTarget !== 'notes') {
    throw new Error('Missing or invalid argument "target": a new fact needs "user" (who the user is) or "notes" (environment, conventions)')
  }
  const target: MemoryTarget = rawTarget
  // decision (a): the model only ever sees "global" or "project"; the session
  // project id is resolved here in main, never handed to the model. The scope
  // is notes-only: a user fact always lands in global (addFact enforces it).
  const rawScope = typeof args['scope'] === 'string' ? (args['scope'] as string).trim() : ''
  let scope: string
  if (target === 'user') {
    scope = 'global'
  } else if (!rawScope) {
    // omitted: the session's project when it has one, else global
    scope = ctx.projectId ?? 'global'
  } else if (rawScope === 'global') {
    scope = 'global'
  } else if (rawScope === 'project') {
    if (!ctx.projectId) throw new Error('remember_fact scope "project" needs a session project; this session has none')
    scope = ctx.projectId
  } else {
    throw new Error(`Unknown remember_fact scope "${rawScope.slice(0, 40)}"; use "global" or "project"`)
  }
  const res = await addFact(fact, target, scope, 'explicit')
  // 2026-12-17: an explicit write lifts the extraction guard (the user asked
  // to remember again, so auto-extraction may resume for this session)
  clearForgetSession(ctx.sessionId)
  if (res.status === 'refused' && res.refusal) {
    // row 88: a full budget is an error observation carrying the store's
    // entries, so the model can shorten or remove them and retry
    throw new Error(refusalError(res.refusal))
  }
  if (res.status === 'duplicate') {
    // an equivalent entry exists and was refreshed instead of duplicated
    // (row 03 decision (a), kept).
    return { ok: true, observation: 'Already remembered: an equivalent fact exists (its timestamp was refreshed).' }
  }
  const added = res.fact
  if (!added) return { ok: true, observation: 'Nothing was saved: the fact was empty.' }
  return { ok: true, observation: `Remembered fact ${added.id} (${scope === 'global' ? 'global' : 'project'}): ${added.fact}` }
}

export async function forgetFact(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const id = typeof args['id'] === 'string' ? (args['id'] as string).trim() : ''
  const orFact = typeof args['orFact'] === 'string' ? (args['orFact'] as string).trim() : ''
  if (!id && !orFact) throw new Error('Missing or invalid argument: forget_fact needs "id" or "orFact"')
  if (id) {
    // the id must name an existing fact, else an error observation (decision (a))
    const removed = await removeFact(id)
    if (!removed) throw new Error(`Unknown memory id "${id.slice(0, 80)}": no fact with that id; list_facts shows the existing ones`)
    markForgetSession(ctx.sessionId)
    return { ok: true, observation: `Forgot memory fact ${id}.` }
  }
  // orFact: normalized match among global + the session's project facts
  // (decision (a)); every match goes, not just the first. 2026-12-17: the
  // match is a substring in either direction on the normalized keys, so
  // "coffee" removes "User likes coffee in the morning" too - the model
  // never sees the ids in the prompt's facts block and cannot always quote
  // a fact exactly.
  const candidates = await listFacts(ctx.projectId ?? 'global')
  const key = normalizeFactKey(orFact)
  // An exact match wins alone. A substring match needs at least
  // FORGET_MIN_SUBSTRING chars on the shorter side and may catch at most
  // FORGET_MAX_SUBSTRING_MATCHES facts: a short or generic text ("user")
  // would otherwise wipe most of the memory in one call; past the cap the
  // call is refused and the model is pointed at the ids.
  const exact = candidates.filter((f) => normalizeFactKey(f.fact) === key)
  const matches = exact.length > 0 ? exact : candidates.filter((f) => {
    const fk = normalizeFactKey(f.fact)
    if (Math.min(fk.length, key.length) < FORGET_MIN_SUBSTRING) return false
    return fk.includes(key) || key.includes(fk)
  })
  if (matches.length === 0) throw new Error(`No memory fact matches "${orFact.slice(0, 80)}"; list_facts shows what exists`)
  if (exact.length === 0 && matches.length > FORGET_MAX_SUBSTRING_MATCHES) {
    throw new Error(`"${orFact.slice(0, 80)}" matches ${matches.length} facts, too many to forget by text; call list_facts and forget_fact each one by "id"`)
  }
  for (const m of matches) await removeFact(m.id)
  markForgetSession(ctx.sessionId)
  return { ok: true, observation: `Forgot ${matches.length} fact(s) matching: ${orFact.slice(0, 120)}` }
}
