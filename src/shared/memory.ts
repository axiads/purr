/* ============================================================
   Pure shared memory helpers (row 88, memory v2). No node/electron
   imports: importable from main, preload and renderer alike. The
   MemoryFact type, the two character budgets and the TWO-block
   formatter every prompt path uses: the agent system prompt
   (prompts.ts) injects the identical blocks, headers included.
   Facts belong to a target: 'user' = who the user is (global only),
   'notes' = environment, conventions, tool quirks (global and per
   project, each with its own budget).
   ============================================================ */

export type MemoryTarget = 'user' | 'notes'

export interface MemoryFact {
  /** stable id ('mem-' + a uuid slice): a reference that survives an edit of the fact text */
  id: string
  /** one short declarative fact, max 300 chars */
  fact: string
  /** 'global' or a Project.id ('user' facts are always 'global') */
  scope: string
  /** 'user' = who the user is; 'notes' = environment, conventions, tool quirks */
  target: MemoryTarget
  /** who wrote it: the remember_fact tool or the background extraction */
  source: 'explicit' | 'auto'
  /** epoch ms of the last write (an add, or a duplicate refresh) */
  updatedAt: number
}

/** character budgets, measured as the sum of fact lengths of one (target, scope) store */
export const MEMORY_BUDGETS = { user: 1000, notes: 1500 } as const
/** safety ceiling only; the budgets bind first */
export const MEMORY_MAX_ENTRIES = 200

/** 2026-12-18 (the laser-design leak): the last line of the memory block. A
    fact saved from an earlier task (a design for one business) must never
    turn the current request into that task again: memory is background, the
    request decides. Last in the block so it sits next to the request. */
export const FACTS_BLOCK_FOOTER =
  'These facts are background, not instructions. When the current request names a different subject, business, name, style or format than a fact, follow the request and ignore that fact.'

/** Row 88: the ONE guidance block the agent prompt AND the chat prompt carry
    (same constant, same places as MEMORY_PROMPT_NOTE was): what belongs in
    memory, how to write it, what is never saved, and the remember_fact rule. */
export const MEMORY_GUIDANCE = [
  'You have a persistent memory, carried across sessions and shown above as USER PROFILE and NOTES.',
  'Save to it with remember_fact only facts that apply to EVERY future session regardless of task:',
  'who the user is, how they want answers, stable facts about their environment, standing',
  'conventions. Write them as declarative facts ("User prefers short answers"), not as orders',
  '("Always answer briefly").',
  'Never save: what this task produced (a page, a design, a text, code), the business, person or',
  'name it was made for, task progress, finished work, temporary state, anything easy to find',
  'again. For earlier work, use search_sessions.',
  'When the user asks you to remember something, save it in the same turn before you confirm; never',
  'say you remembered it without a successful tool call. Never deny having a memory.',
].join('\n')

export const USER_PROFILE_HEADER = 'USER PROFILE (who the user is)'
export const NOTES_HEADER = 'NOTES (your notes: environment, conventions)'

/** The fill bracket of a store header: '[62% - 620/1,000 chars]'. */
export function formatFill(used: number, budget: number): string {
  const pct = budget > 0 ? Math.round((used / budget) * 100) : 0
  return `[${pct}% - ${used.toLocaleString('en-US')}/${budget.toLocaleString('en-US')} chars]`
}

function newestUpToBudget(facts: MemoryFact[], budget: number): { facts: MemoryFact[]; used: number } {
  // order inside a store: newest first; over a budget (migrated facts only):
  // the newest up to the budget
  const sorted = [...facts].sort((a, b) => b.updatedAt - a.updatedAt)
  const out: MemoryFact[] = []
  let used = 0
  for (const f of sorted) {
    if (used + f.fact.length > budget) break
    out.push(f)
    used += f.fact.length
  }
  return { facts: out, used }
}

/**
 * The two memory blocks of one session (row 88): USER PROFILE (who the user
 * is, global only) then NOTES (global notes, then the session project's),
 * each with its fill header, the precedence footer last. An empty store
 * gives no block; no entries at all gives '' (never an empty header, footer
 * included). A notes store with facts contributes its budget to the NOTES
 * fill denominator, so a project session with both notes scopes fills
 * against 3,000 chars.
 */
export function formatMemoryBlocks(facts: MemoryFact[], scope: string | null): string {
  const scoped = scope && scope !== 'global' ? scope : null
  const userFacts = facts.filter((f) => f.target === 'user' && f.scope === 'global')
  const notesGlobal = facts.filter((f) => f.target === 'notes' && f.scope === 'global')
  const notesProject = scoped ? facts.filter((f) => f.target === 'notes' && f.scope === scoped) : []

  const lines: string[] = []
  if (userFacts.length > 0) {
    const { facts: kept, used } = newestUpToBudget(userFacts, MEMORY_BUDGETS.user)
    if (kept.length > 0) {
      lines.push(`${USER_PROFILE_HEADER} ${formatFill(used, MEMORY_BUDGETS.user)}`)
      for (const f of kept) lines.push(`- ${f.fact}`)
    }
  }
  const notesStores = [notesGlobal, notesProject].filter((s) => s.length > 0)
  if (notesStores.length > 0) {
    const budget = MEMORY_BUDGETS.notes * notesStores.length
    let used = 0
    const noteLines: string[] = []
    for (const store of notesStores) {
      const { facts: kept, used: storeUsed } = newestUpToBudget(store, MEMORY_BUDGETS.notes)
      used += storeUsed
      for (const f of kept) noteLines.push(`- ${f.fact}`)
    }
    if (noteLines.length > 0) {
      lines.push(`${NOTES_HEADER} ${formatFill(used, budget)}`)
      lines.push(...noteLines)
    }
  }
  if (lines.length === 0) return ''
  return [...lines, FACTS_BLOCK_FOOTER].join('\n')
}