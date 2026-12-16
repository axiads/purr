/* Refactor C2: the skills tools and the memory tools, moved verbatim from tools.ts. */
import { join } from 'node:path'
import { addFact, listFacts, normalizeFactKey, removeFact } from '../../../memory/index'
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
  const skill = (ctx.skills ?? []).find((s) => s.name === n && s.enabled)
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
/* Neither tool takes or returns a file path (plan 1.4): remember_fact writes
   one durable fact through memory.ts, forget_fact removes one. Every refusal
   is an error observation; nothing is written when the call is refused. */

export async function rememberFact(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const fact = typeof args['fact'] === 'string' ? (args['fact'] as string).trim() : ''
  if (!fact) throw new Error('Missing or invalid argument "fact"')
  // decision (a): the model only ever sees "global" or "project"; the session
  // project id is resolved here in main, never handed to the model.
  const rawScope = typeof args['scope'] === 'string' ? (args['scope'] as string).trim() : ''
  let scope: string
  if (!rawScope) {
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
  const added = await addFact(fact, scope, 'explicit')
  if (!added) {
    // addFact returned null on a non-empty fact: an equivalent entry exists
    // and was refreshed instead of duplicated (row 03 decision (a)).
    return { ok: true, observation: 'Already remembered: an equivalent fact exists (its timestamp was refreshed).' }
  }
  return { ok: true, observation: `Remembered fact ${added.id} (${scope === 'global' ? 'global' : 'project'}): ${added.fact}` }
}

export async function forgetFact(ctx: ContainmentContext, args: Record<string, unknown>): Promise<ToolResult> {
  const id = typeof args['id'] === 'string' ? (args['id'] as string).trim() : ''
  const orFact = typeof args['orFact'] === 'string' ? (args['orFact'] as string).trim() : ''
  if (!id && !orFact) throw new Error('Missing or invalid argument: forget_fact needs "id" or "orFact"')
  if (id) {
    // the id must name an existing fact, else an error observation (decision (a))
    const removed = await removeFact(id)
    if (!removed) throw new Error(`Unknown memory id "${id.slice(0, 80)}": no fact with that id`)
    return { ok: true, observation: `Forgot memory fact ${id}.` }
  }
  // orFact: normalized-text match among global + the session's project facts
  // (decision (a)); every match goes, not just the first.
  const candidates = await listFacts(ctx.projectId ?? 'global')
  const key = normalizeFactKey(orFact)
  const matches = candidates.filter((f) => normalizeFactKey(f.fact) === key)
  if (matches.length === 0) throw new Error(`No memory fact matches "${orFact.slice(0, 80)}"`)
  for (const m of matches) await removeFact(m.id)
  return { ok: true, observation: `Forgot ${matches.length} fact(s) matching: ${orFact.slice(0, 120)}` }
}
