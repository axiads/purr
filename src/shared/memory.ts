/* ============================================================
   Pure shared memory helpers (row 03). No node/electron imports:
   importable from main, preload and renderer alike. The MemoryFact
   type, the context selection and the ONE facts-block formatter
   every prompt path uses (row 03 decision (d)): the agent system
   prompt (prompts.ts) injects the identical block, header included
   (row 62: every message runs through the agent; the single-shot
   chat path is gone).
   ============================================================ */

export interface MemoryFact {
  /** stable id ('mem-' + a uuid slice): a reference that survives an edit of the fact text */
  id: string
  /** one short durable fact, max 300 chars */
  fact: string
  /** 'global' or a Project.id */
  scope: string
  /** who wrote it: the remember_fact tool or the background extraction */
  source: 'explicit' | 'auto'
  /** epoch ms of the last write (an add, or a duplicate refresh) */
  updatedAt: number
}

export const FACTS_BLOCK_HEADER =
  "Known facts about the user and this project (from purr's memory, global first, each group newest first):"

/** Row 42 part 19: the ONE sentence the system prompt of plain chat AND of
    every agent mode carries (imported by prompts.ts's systemPrompt and by
    the renderer's systemPromptBase): the model knows it has a memory, that
    facts are saved automatically and on an explicit request, and must not
    deny it (no "I cannot write to my memory"). */
export const MEMORY_PROMPT_NOTE =
  'Facts about the user and this project persist across sessions in a local memory, '
  + 'saved automatically and when the user explicitly asks. '
  + 'Never deny having a memory or say you cannot remember or write to it. '
  + 'When the user asks you to remember something, save it with remember_fact '
  + 'in the same turn, before you confirm; never say you remembered it without a successful tool call.'

/** the context block never exceeds ~1200 chars with a full memory (plan 1.3, M7) */
export const FACTS_CONTEXT_MAX_CHARS = 1200

/**
 * The one facts block (decision (d)): the header plus '- ' lines, one per
 * fact text, in the order given (selectContextFacts orders them). An empty
 * list gives an empty string: no block at all, never an empty header.
 */
export function formatFactsBlock(facts: string[]): string {
  if (facts.length === 0) return ''
  return [FACTS_BLOCK_HEADER, ...facts.map((f) => `- ${f}`)].join('\n')
}

/**
 * The facts for the context: global first, then the session's project, each
 * group newest first; capped so formatFactsBlock's output never exceeds
 * FACTS_CONTEXT_MAX_CHARS. scope null or 'global' = global facts only; a
 * project id = global + that project. A fact is max 300 chars, so the first
 * one always fits and is never dropped.
 */
export function selectContextFacts(facts: MemoryFact[], scope: string | null): MemoryFact[] {
  const global = facts
    .filter((f) => f.scope === 'global')
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const project = scope && scope !== 'global'
    ? facts.filter((f) => f.scope === scope).sort((a, b) => b.updatedAt - a.updatedAt)
    : []
  const out: MemoryFact[] = []
  // the exact length formatFactsBlock will produce for the chosen lines
  let used = FACTS_BLOCK_HEADER.length
  for (const f of [...global, ...project]) {
    const line = `- ${f.fact}`
    if (out.length > 0 && used + 1 + line.length > FACTS_CONTEXT_MAX_CHARS) break
    out.push(f)
    used += 1 + line.length
  }
  return out
}