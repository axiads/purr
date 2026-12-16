/* ============================================================
   Summary compaction (row 29, continuity design
   2.4 + 2.6). PURE module: imports only from src/shared/
   (plan 2.6 item 3: the renderer may import only src/shared/,
   tsconfig.web), so the model call itself lives in
   src/main/domains/agent-runtime/internal/summary.ts and the two deterministic compaction
   functions the run-notes orchestration needs are injected by
   the caller (CompactNotesDeps below). No node, no DOM, no
   electron; importable from scripts/test-continuity.mjs.
   ============================================================ */
import type { ChatMessage } from './contracts/types'
import type { HistoryMessage } from './contracts/agent'
import type { HistorySource } from './history'
import { basename } from './history'
import { truncate, TRUNCATION_MARKER } from './truncate'

/** Answer cap of one summary call (plan 2.4). */
export const SUMMARY_MAX_TOKENS = 512
/** Stored notes / session summary are cut here (plan 2.4). */
export const SUMMARY_MAX_CHARS = 3000
export const SUMMARY_TIMEOUT_MS = 30_000
/** A run makes at most this many summary calls; after that only
    deterministic compaction (plan 2.4). */
export const SUMMARY_MAX_CALLS_PER_RUN = 3
/** Of usableTokens (plan 2.4). */
export const SESSION_SUMMARY_TRIGGER = 0.5
/** Messages never summarized (plan 2.4). */
export const SESSION_KEEP_RECENT = 4

export const SUMMARY_PROMPT = [
  'Summarize the material below for your own later use. Keep, as short bullet points:',
  '- the user goal and every explicit instruction or constraint;',
  '- decisions taken and why;',
  '- facts learned (names, numbers, paths, values, errors) exactly as written;',
  '- files read or changed and what changed;',
  '- open questions and next steps.',
  'Drop chatter and anything already done and irrelevant. Plain text, no JSON, no code fences,',
  'at most 25 bullets. Write in the language of the user.',
].join('\n')

/** The block header the session summary travels under (plan 2.4/2.6 item 2). */
export const SUMMARY_HISTORY_PREFIX = 'Summary of the earlier conversation:'
/** The notes block header inside the system message (plan 2.4, 2.6 item 6). */
export const NOTES_BLOCK_HEADER = 'Notes from earlier steps (keep using them):'

/**
 * Plan 2.6 item 1: session messages have no stable ids (TextMsg has no id,
 * the nid counter restarts at 1 on every launch), so coverage is a count:
 * coveredCount = how many leading entries of session.messages the summary
 * covers.
 */
export interface SessionSummary {
  text: string
  coveredCount: number
  createdAt: number
  source: 'auto' | 'manual'
}

/** The session:compact answer (plan 2.6 item 7). Every skip sends the
    request as today; main never throws and never writes the session. */
export type SessionCompactResult =
  | { summary: SessionSummary }
  | { skipped: 'nothing' | 'below-threshold' | 'no-gain' | 'failed' }

/* ---------------- the summary request ---------------- */

/**
 * Shortens the items so the whole request stays within maxChars (plan 2.6
 * item 4): the previous summary is kept whole, the new items are cut with
 * the shared truncate marker, the oldest shortened first. maxChars covers
 * the system prompt plus the user message; an invalid (non-positive or
 * non-finite) maxChars cuts nothing.
 */
function fitItemsToBudget(items: string[], budget: number): string[] {
  const joinedChars = (arr: string[]): number =>
    arr.reduce((n, s) => n + s.length, 0) + Math.max(0, arr.length - 1)
  let out = items.slice()
  let total = joinedChars(out)
  if (total <= budget) return out
  let excess = total - budget
  for (let i = 0; i < out.length && excess > 0; i++) {
    const cur = out[i].length
    if (cur === 0) continue
    // the length this item gives up to, so the total lands on the budget
    const target = Math.max(0, cur - excess)
    if (target >= TRUNCATION_MARKER.length) {
      // truncate appends the marker only when the input was longer (it was:
      // target < cur), so the result is exactly target characters long
      out[i] = truncate(out[i], target - TRUNCATION_MARKER.length)
    } else {
      // the budget leaves no room for the marker: a hard cut
      out[i] = out[i].slice(0, target)
    }
    excess -= cur - out[i].length
  }
  // items emptied by the cut no longer take part (they would keep a newline)
  return out.filter((s) => s.length > 0)
}

/**
 * Builds the messages of one summary call (plan 2.4): SUMMARY_PROMPT as
 * system, then "Previous summary:\n<prev>\n\nNew material:\n<items>" as ONE
 * user message. The previous block is omitted when there is no previous
 * summary. See fitItemsToBudget for the maxChars cutting (plan 2.6 item 4).
 */
export function buildSummaryRequest(previous: string | null, items: string[], maxChars: number): ChatMessage[] {
  const prevText = typeof previous === 'string' ? previous.trim() : ''
  const list = (Array.isArray(items) ? items : [])
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter((s) => s.length > 0)
  const prevBlock = prevText.length > 0 ? `Previous summary:\n${prevText}\n\n` : ''
  const head = 'New material:\n'
  const overhead = SUMMARY_PROMPT.length + prevBlock.length + head.length
  const fitted = Number.isFinite(maxChars) && maxChars > 0
    ? fitItemsToBudget(list, Math.max(0, maxChars - overhead))
    : list
  return [
    { role: 'system', content: SUMMARY_PROMPT },
    { role: 'user', content: prevBlock + head + fitted.join('\n') },
  ]
}

/**
 * Cleans one raw summary answer (plan 2.4): trims, strips code-fence marker
 * lines (the content inside stays: a model that wraps the whole answer in
 * fences still leaves a usable summary), drops a leading "Summary:" label
 * (the rest of the line stays; the line goes when nothing follows the
 * label), cuts at SUMMARY_MAX_CHARS with the shared marker. Returns null for
 * an empty, whitespace-only or non-text answer. A JSON answer or a refusal
 * is kept as text when non-empty (plan 2.4 edge case).
 */
export function cleanSummary(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const lines = raw.split('\n').filter((l) => !/^\s*```/.test(l))
  let text = lines.join('\n').trim()
  if (!text) return null
  const nl = text.indexOf('\n')
  const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim()
  const restLines = (nl >= 0 ? text.slice(nl + 1) : '').split('\n')
  const m = /^summary\s*:\s*/i.exec(firstLine)
  if (m) {
    const tail = firstLine.slice(m[0].length).trim()
    text = (tail ? [tail, ...restLines] : restLines).join('\n').trim()
  }
  if (!text) return null
  return text.length > SUMMARY_MAX_CHARS ? truncate(text, SUMMARY_MAX_CHARS) : text
}

/* ---------------- the session summary ---------------- */

/**
 * The item texts the messages in [from, to) give under the buildHistory
 * rules WITHOUT its caps (plan 2.6 item 1): "user: ..." / "assistant: ..."
 * lines, the run answer plus its files-written line. A stopped or running
 * run, a done run whose answer equals its error and a demo result give no
 * item; the caller still counts them as covered.
 */
export function sessionItems(messages: HistorySource[], from: number, to: number): string[] {
  const list = Array.isArray(messages) ? messages : []
  const start = Math.max(0, Math.min(Number.isFinite(from) ? Math.floor(from) : 0, list.length))
  const end = Math.max(start, Math.min(Number.isFinite(to) ? Math.floor(to) : 0, list.length))
  const out: string[] = []
  for (let i = start; i < end; i++) {
    const m = list[i]
    if (!m || typeof m !== 'object') continue
    if (m.kind === 'text') {
      // row 49 part 2: the 'No model connected' notice is UI, not knowledge
      if (m.noModel === true) continue
      const text = typeof m.text === 'string' ? m.text.trim() : ''
      if (!text) continue
      out.push(`${m.role === 'user' ? 'user' : 'assistant'}: ${text}`)
    } else if (m.kind === 'run') {
      if (m.status !== 'done') continue
      const answer = typeof m.answer === 'string' ? m.answer : ''
      if (!answer.trim()) continue
      if (typeof m.error === 'string' && m.error.length > 0 && answer === m.error) continue
      let content = answer.trim()
      const paths = (Array.isArray(m.artifacts) ? m.artifacts : [])
        .map((a) => (a && typeof a.path === 'string' ? basename(a.path) : ''))
        .filter((p) => p.length > 0)
      if (paths.length > 0) content += `\n[files written by this run: ${paths.join(', ')}]`
      out.push(`assistant: ${content}`)
    }
    // demo `result` messages: no item, still covered (plan 2.6 item 1)
  }
  return out
}

function isUserText(m: HistorySource | undefined): boolean {
  return !!m && typeof m === 'object' && m.kind === 'text' && m.role === 'user'
}

/**
 * Which messages a session compaction covers (plan 2.6 item 1): indices
 * prev?.coveredCount ?? 0 up to messages.length - SESSION_KEEP_RECENT, and
 * the item texts those covered messages give. No item means nothing to
 * cover (the caller answers skipped 'nothing'). A coveredCount larger than
 * the message list (a corrupted file) clears the summary: coverage restarts
 * from 0.
 */
export function selectForSessionSummary(
  messages: HistorySource[],
  prev: SessionSummary | null,
): { upTo: number; items: string[] } {
  const list = Array.isArray(messages) ? messages : []
  const prevCount = prev && Number.isFinite(prev.coveredCount) && prev.coveredCount >= 0
    && Math.floor(prev.coveredCount) <= list.length
    ? Math.floor(prev.coveredCount)
    : 0
  let upTo = Math.max(prevCount, list.length - SESSION_KEEP_RECENT)
  // review 1: the first uncovered message must be a user message. sanitizeHistory
  // drops a leading assistant entry, so an answer left just after the boundary
  // would reach the model neither in the summary nor in the history; the
  // boundary moves back instead (one more message kept, nothing lost).
  while (upTo > prevCount && upTo < list.length && !isUserText(list[upTo])) upTo--
  return { upTo, items: sessionItems(list, prevCount, upTo) }
}

/**
 * Puts the session summary in front of the conversation (plan 2.6 item 2):
 * "Summary of the earlier conversation:\n<text>" merges into the first
 * history entry with a blank line between them (the first entry is always
 * `user` after sanitizeHistory), so two `user` messages never follow each
 * other. With an empty history the same block goes in front of `prompt`, in
 * one user message. Returns the entries that REPLACE the [history + prompt]
 * region: with a non-empty history and a prompt given, the result is the
 * merged history followed by the prompt entry; with an empty history it is
 * the single merged user message (the caller sends no separate prompt). A
 * blank summary leaves the region as [history, prompt].
 */
export function applySessionSummary(
  history: HistoryMessage[],
  summary: string,
  prompt?: string,
): HistoryMessage[] {
  const text = typeof summary === 'string' ? summary.trim() : ''
  const list = Array.isArray(history) ? history : []
  const promptEntry: HistoryMessage | null =
    prompt !== undefined && typeof prompt === 'string' ? { role: 'user', content: prompt } : null
  if (!text) return promptEntry ? [...list, promptEntry] : list
  const block = `${SUMMARY_HISTORY_PREFIX}\n${text}`
  if (list.length > 0) {
    const first = list[0]
    const head: HistoryMessage[] = first && first.role === 'user'
      ? [{ role: 'user', content: `${block}\n\n${first.content}` }, ...list.slice(1)]
      : [{ role: 'user', content: block }, ...list]
    return promptEntry ? [...head, promptEntry] : head
  }
  // empty history: the block goes in front of the current prompt
  const tail = promptEntry ? promptEntry.content.trim() : ''
  return [{ role: 'user', content: tail ? `${block}\n\n${tail}` : block }]
}

/**
 * Main-side validation of the request's own summary field (plan 2.6
 * item 2): a string, trimmed, cut at SUMMARY_MAX_CHARS with the shared
 * marker, blank -> none. Used for AgentStartRequest.summary and the chat
 * request's field; main never trusts the renderer payload.
 */
export function normalizeSummaryField(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  return text.length > SUMMARY_MAX_CHARS ? truncate(text, SUMMARY_MAX_CHARS) : text
}

/* ---------------- the run notes ---------------- */

/** The run-notes state, created once per run and kept for its whole life
    (plan 2.4: run notes are not persisted, they live for one run). */
export interface RunNotesState {
  /** the run's base system prompt, kept so the notes block is replaced,
      never appended twice (plan 2.6 item 6) */
  baseSystem: string
  /** the rolling notes text; null until the first successful summary */
  notes: string | null
  /** summary calls made by this run so far */
  calls: number
}

/* Structural twins of context.ts's ContextBudget / CompactResult: the pure
   shared module cannot import main (plan 2.6 item 3), and the real functions
   are assignable because the shapes are identical. */
export interface SummaryBudget {
  windowTokens: number
  reserveTokens: number
  turnTokens: number
  usableTokens: number
}
export interface SummaryCompactOpts {
  protectedHead: number
  budget: SummaryBudget
  divisor: number
}
export interface SummaryCompactResult {
  messages: ChatMessage[]
  compacted: number
  tokensBefore: number
  tokensAfter: number
  overBudget: boolean
}

/**
 * The two deterministic functions the orchestration runs, injected by the
 * caller: the loop passes the real ones from src/main/domains/agent-runtime/internal/context.ts,
 * the tests pass them too (they import both modules). Plan 2.6 item 6
 * keeps compactMessages pure and synchronous; the purity rule of item 3
 * forbids this module from importing it, so it travels through here.
 */
export interface CompactNotesDeps {
  observationsToStub: (messages: ChatMessage[], opts: SummaryCompactOpts) => number[]
  compactMessages: (messages: ChatMessage[], opts: SummaryCompactOpts) => SummaryCompactResult
}

export interface CompactWithNotesResult extends SummaryCompactResult {
  /** a summary call was needed or made and failed: the previous notes are
      kept and the step detail gets the suffix (plan 2.6 item 6) */
  summaryFailed: boolean
}

/**
 * The run-notes orchestration (plan 2.4 + 2.6 item 6), pure async: when the
 * stage-1 stub set is non-empty and the run made fewer than
 * SUMMARY_MAX_CALLS_PER_RUN calls, one summarize call receives the previous
 * notes plus the stubbed observations and the tool calls before them (cut
 * to budget.usableTokens * divisor, plan 2.6 item 4); then compactMessages
 * runs; then messages[0] is re-rendered as the base system prompt plus the
 * notes block when notes exist. A failed, empty or throwing summarize keeps
 * the previous notes and reports summaryFailed; past the call cap only the
 * deterministic path runs. summarize is injected: the loop passes the
 * provider call, C23-C24 pass a fake.
 */
export async function compactWithNotes(
  messages: ChatMessage[],
  opts: SummaryCompactOpts,
  notesState: RunNotesState,
  summarize: (req: ChatMessage[]) => Promise<string | null>,
  deps: CompactNotesDeps,
): Promise<CompactWithNotesResult> {
  let summaryFailed = false
  const stubIdx = deps.observationsToStub(messages, opts)
  if (stubIdx.length > 0 && notesState.calls < SUMMARY_MAX_CALLS_PER_RUN) {
    notesState.calls += 1
    // the items: the stubbed observations and the tool calls before them
    const items: string[] = []
    for (const i of stubIdx) {
      const before = i - 1 > opts.protectedHead ? messages[i - 1] : undefined
      if (before && before.role === 'assistant' && typeof before.content === 'string' && before.content.trim()) {
        items.push(`assistant: ${before.content}`)
      }
      const obs = messages[i]
      if (obs && obs.role === 'user' && typeof obs.content === 'string' && obs.content.trim()) {
        items.push(`user: ${obs.content}`)
      }
    }
    const maxChars = opts.budget.usableTokens * opts.divisor
    let raw: string | null = null
    try {
      raw = await summarize(buildSummaryRequest(notesState.notes, items, maxChars))
    } catch {
      raw = null
    }
    const cleaned = cleanSummary(typeof raw === 'string' ? raw : '')
    if (cleaned !== null) notesState.notes = cleaned
    else summaryFailed = true
  }
  const result = deps.compactMessages(messages, opts)
  let out = result.messages
  if (notesState.notes !== null && out.length > 0 && out[0]?.role === 'system') {
    const want = `${notesState.baseSystem}\n\n${NOTES_BLOCK_HEADER}\n${notesState.notes}`
    if (out[0].content !== want) {
      out = out.slice()
      out[0] = { role: 'system', content: want }
    }
  }
  return { ...result, messages: out, summaryFailed }
}