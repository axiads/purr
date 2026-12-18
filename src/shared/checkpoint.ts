import { TOKEN_ESTIMATE_DIVISOR, usableContextWindow } from './contextPolicy'

export const CHECKPOINT_SECTIONS = ['GOAL', 'COMPLETED', 'PENDING', 'CURRENT_STATE', 'NEXT_STEP', 'FILES', 'CHECKS', 'DECISIONS'] as const
export type CheckpointSection = typeof CHECKPOINT_SECTIONS[number]
export interface UserInstruction { id: string; text: string; source: 'user' | 'steering' }
export interface WorkingState {
  plan: { id: string; label: string; status?: string }[]
  files: string[]
  filesOmitted?: number
  checks: { command: string; ok: boolean; exitCode?: number | null }[]
  skills: string[]
  lastAction?: string
  verification?: { paths: string[]; unknownChanges: boolean; failedChecks: string[] }
}
export function emptyWorkingState(): WorkingState { return { plan: [], files: [], checks: [], skills: [] } }
export function summaryOutputTokens(window?: number): number { return Math.max(512, Math.min(4096, Math.floor(usableContextWindow(window) / 8))) }
export function summaryCharacterBudget(window?: number): number { return Math.floor(summaryOutputTokens(window) * TOKEN_ESTIMATE_DIVISOR) }

export function collectUserInstructions(messages: unknown): UserInstruction[] {
  if (!Array.isArray(messages)) return []
  const out: UserInstruction[] = []
  messages.forEach((value, index) => {
    if (!value || typeof value !== 'object') return
    const m = value as Record<string, unknown>
    if (m.kind === 'text' && m.role === 'user' && typeof m.text === 'string' && m.text.trim()) out.push({ id: typeof m.id === 'string' ? m.id : `legacy-user-${index}`, text: m.text.trim(), source: 'user' })
    if (m.kind === 'run' && Array.isArray(m.userInstructions)) for (const raw of m.userInstructions) {
      if (raw && typeof raw.id === 'string' && typeof raw.text === 'string' && raw.text.trim() && raw.source === 'steering') out.push({ id: raw.id, text: raw.text.trim(), source: 'steering' })
    }
  })
  return out
}

/** First and newest are exact, even when together they exceed the target.
 * Drop oldest middle entries explicitly rather than paraphrasing constraints. */
export function userInstructionsBlock(instructions: UserInstruction[], maxChars: number): string {
  const unique = [...new Map(instructions.map((item) => [item.id, item])).values()]
  if (!unique.length) return ''
  let kept = unique.length === 1 ? unique : [unique[0], unique[unique.length - 1]]
  const render = (items: UserInstruction[]): string => 'Earlier user requests and corrections, verbatim, in order (newer instructions take precedence):\n' + items.map((item) => JSON.stringify({ source: item.source, text: item.text })).join('\n')
  for (let index = unique.length - 2; index > 0; index--) {
    const candidate = [unique[0], ...unique.slice(index)]
    if (render(candidate).length > maxChars) break
    kept = candidate
  }
  const omitted = unique.length - kept.length
  return render(kept) + (omitted ? `\n[${omitted} middle user instruction(s) omitted from this view; originals remain in the session/transcript.]` : '')
}

/** Summary text is data, never a system instruction. Missing sections can only
 * be completed after the response is recognisably a checkpoint. */
export function checkedCheckpoint(text: string, fill: Partial<Record<CheckpointSection, string>> = {}): string | null {
  if (typeof text !== 'string') return null
  const clean = text.split('\n').filter((line) => !/^\s*```/.test(line)).join('\n').replace(/^\s*Summary:\s*/i, '').trim()
  const sections = new Map<string, string>()
  const headings = [...clean.matchAll(/^\s*(?:#{1,6}\s*)?(GOAL|COMPLETED|PENDING|CURRENT_STATE|NEXT_STEP|FILES|CHECKS|DECISIONS)\s*:?\s*$/gm)]
  if (headings.length < 2 || clean.length < 100) return null
  headings.forEach((match, index) => sections.set(match[1], clean.slice(match.index! + match[0].length, headings[index + 1]?.index ?? clean.length).trim()))
  return CHECKPOINT_SECTIONS.map((section) => `## ${section}\n${fill[section] || sections.get(section) || '(none recorded)'}`).join('\n\n')
}

export function workingStateSections(state?: WorkingState): Partial<Record<CheckpointSection, string>> {
  if (!state) return {}
  return {
    ...(state.plan.length ? {
      COMPLETED: state.plan.filter((step) => step.status === 'done').map((step) => step.label).join('\n') || '(none recorded)',
      PENDING: state.plan.filter((step) => step.status !== 'done').map((step) => `${step.status ?? 'pending'}: ${step.label}`).join('\n') || '(none recorded)',
      NEXT_STEP: state.plan.find((step) => step.status === 'running' || step.status === 'pending')?.label || '(none recorded)',
    } : {}),
    ...(state.lastAction ? { CURRENT_STATE: state.lastAction } : {}),
    ...(state.files.length ? { FILES: state.files.join('\n') + (state.filesOmitted ? `\n[${state.filesOmitted} older paths remain in the original transcript]` : '') } : {}),
    ...(state.checks.length || state.verification ? { CHECKS: JSON.stringify({ lastChecks: state.checks, verification: state.verification, currentChangesVerified: !!state.verification && !state.verification.unknownChanges && state.verification.paths.length === 0 && state.verification.failedChecks.length === 0 }) } : {}),
  }
}

/** Preserve both ends of a result, with a pointer to its original record. */
export function resultExcerpt(text: string, maxChars: number, reference = 'the original transcript; re-read the file or narrow the command output'): string {
  if (text.length <= maxChars) return text
  const original = reference.match(/purr-history:run-[\w-]+:\d+/)?.[0] ?? text.match(/\[Original result: (purr-history:run-[\w-]+:\d+)\]\s*$/)?.[1]
  if (original) reference = original
  const note = (omitted: number): string => `\n[${omitted} characters omitted from the middle; recover from ${reference}]\n`
  let room = Math.max(0, maxChars - note(text.length).length)
  const marker = note(text.length - room)
  room = Math.max(0, maxChars - marker.length)
  const head = Math.ceil(room * 0.6)
  return text.slice(0, head) + marker + (room - head > 0 ? text.slice(-(room - head)) : '')
}

/** Attach a stable source even when the visible result did not need clipping. */
export function observationExcerpt(text: string, maxChars: number, reference?: string): string {
  const original = reference?.match(/purr-history:run-[\w-]+:\d+/)?.[0]
  if (!original) return resultExcerpt(text, maxChars)
  const footer = `\n[Original result: ${original}]`
  return resultExcerpt(text, Math.max(256, maxChars - footer.length), original) + footer
}
