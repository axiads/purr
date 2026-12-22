import { resultExcerpt } from '../../../../shared/checkpoint'
/* ============================================================
   Deterministic context compaction (M5C row 08, plan
   continuity design section 2). Pure module: only the
   ChatMessage type, the shared truncate helper and
   extractFirstJsonObject from jsonRepair.ts; importable from
   scripts/test-continuity.mjs without electron. No extra model
   call and no new event kind (row 08): compaction is deterministic
   TypeScript, and the loop shows it as a step_end detail suffix.
   ============================================================ */
import type { ChatMessage } from '../../../../shared/contracts/types'
import { allocateAnswerTokens, estimateMessageTokens, DEFAULT_CONTEXT_WINDOW, TOKEN_ESTIMATE_DIVISOR, type ContextUsage } from '../../../../shared/contextPolicy'
export { DEFAULT_CONTEXT_WINDOW } from '../../../../shared/contextPolicy'
import { truncate } from '../../../../shared/truncate'
import { extractFirstJsonObject } from '../../../lib/jsonRepair'

/** Legacy exported constant; capacity is never increased to meet this value. */
export const MIN_USABLE_TOKENS = 1024
/** Start compacting at 70% of usable (plan 2.1). */
export const COMPACT_THRESHOLD = 0.7
/** The last two observations stay intact (plan 2.1). */
export const KEEP_FULL_OBSERVATIONS = 2
export const COMPACT_SUMMARY_CHARS = 160
export const COMPACT_TOOLCALL_ARG_CHARS = 120
export const STAGE2_OBSERVATION_CHARS = 1500
export const OBSERVATION_PREFIX = 'OBSERVATION from '
export const COMPACTED_MARK = '(compacted)'
/** Lines a compacted stub must not drop: failures and their traces. */
const ERROR_LINE_RE = /\b(error|exception|failed|failure|traceback|refused|timed?\s*out|not found)\b|exit code [1-9]/i
/** An unparsable assistant reply is cut to 300 chars (plan 2.2 stage 1). */
const TOOLCALL_UNPARSABLE_MAX_CHARS = 300

export interface ContextBudget {
  usage?: ContextUsage
  /** model contextLength ?? DEFAULT_CONTEXT_WINDOW */
  windowTokens: number
  /** Automatically allocated safety space, separate from the answer. */
  reserveTokens: number
  /** Reply target actually allocated for this run. */
  turnTokens: number
  /** Actual input capacity; an impossible configuration has zero capacity. */
  usableTokens: number
}

export function contextBudget(windowTokens: number | undefined, reserveTokens: number, turnTokens: number): ContextBudget {
  const window = typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0
    ? windowTokens
    : DEFAULT_CONTEXT_WINDOW
  const reserve = typeof reserveTokens === 'number' && Number.isFinite(reserveTokens) && reserveTokens > 0 ? reserveTokens : 0
  const turn = typeof turnTokens === 'number' && Number.isFinite(turnTokens) && turnTokens > 0 ? turnTokens : 0
  return {
    windowTokens: window,
    reserveTokens: reserve,
    turnTokens: turn,
    usableTokens: Math.max(0, window - reserve - turn),
  }
}

/** Allocate a reply target from at most half the space remaining after protected input.
 * The configured output remains an upper bound; every attempt is fitted again. */
export function allocateTurnTokens(window: number | undefined, reserve: number, requested: number, protectedTokens = 0): number {
  return allocateAnswerTokens(window, reserve, requested, protectedTokens)
}

/** Includes retry messages. Returns zero when no useful reply can fit. */
export function fitTurnTokens(messages: ChatMessage[], budget: ContextBudget, requested: number, divisor: number): number {
  if (!Number.isFinite(requested) || requested < 64) return 0
  const available = Math.floor(budget.windowTokens - budget.reserveTokens - estimateTokens(messages, divisor, budget.usage) - 128)
  return available < 64 ? 0 : Math.min(Math.floor(requested), available)
}

/** ceil(sum(content.length + 4) / divisor); the +4 approximates per-message overhead (plan 2.1). */
export function estimateTokens(messages: ChatMessage[], divisor = TOKEN_ESTIMATE_DIVISOR, usage?: ContextUsage): number {
  const list = Array.isArray(messages) ? messages : []
  return usage ? usage.estimate(list, divisor) : estimateMessageTokens(list, divisor)
}

/**
 * "OBSERVATION from read_document (compacted): Content of a.txt: first line... [5421 chars omitted]"
 * The tool name comes from the header, the first non-empty line of the body is
 * cut at COMPACT_SUMMARY_CHARS, and the omitted char count is reported. A
 * content without the observation prefix still summarizes to its first line.
 */
export function summarizeObservation(content: string): string {
  const text = typeof content === 'string' ? content : ''
  let tool = 'tool'
  let body = text
  if (text.startsWith(OBSERVATION_PREFIX)) {
    const nl = text.indexOf('\n')
    const header = nl >= 0 ? text.slice(OBSERVATION_PREFIX.length, nl) : text.slice(OBSERVATION_PREFIX.length)
    const colon = header.indexOf(':')
    tool = (colon >= 0 ? header.slice(0, colon) : header).trim() || 'tool'
    body = nl >= 0 ? text.slice(nl + 1) : ''
  }
  const lines = body.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
  const firstLine = lines[0] ?? ''
  const parts: string[] = [firstLine.slice(0, COMPACT_SUMMARY_CHARS)]
  // Keep the signal a first-line-only stub used to drop: the first error-like
  // line (a build/test failure lives at the end, not the start) and the last
  // line, when distinct from the first.
  const errorLine = lines.slice(1).find((l) => ERROR_LINE_RE.test(l))
  if (errorLine) parts.push(`error: ${errorLine.slice(0, 120)}`)
  const lastLine = lines[lines.length - 1]
  if (lastLine && lastLine !== firstLine && lastLine !== errorLine) parts.push(`last: ${lastLine.slice(0, 80)}`)
  const line = parts.join(' | ')
  const header = `${OBSERVATION_PREFIX}${tool} ${COMPACTED_MARK}: `
  const omitted = Math.max(0, text.length - header.length - line.length)
  return header + line + (omitted > 0 ? `... [${omitted} chars omitted]` : '')
}

/**
 * {"tool":"write_report","args":{"path":"r.md","content":"# Rep... [3870 chars omitted]"}}
 * The first JSON object is re-serialized with every string argument longer
 * than COMPACT_TOOLCALL_ARG_CHARS cut and marked; the tool name and short
 * arguments (paths, queries) stay, so the model still knows what it did. An
 * unparsable reply is cut to 300 chars (plan 2.2 stage 1).
 */
export function summarizeToolCall(raw: string): string {
  const text = typeof raw === 'string' ? raw : ''
  const obj = extractFirstJsonObject(text)
  if (obj === null) return text.slice(0, TOOLCALL_UNPARSABLE_MAX_CHARS)
  let parsed: unknown
  try {
    parsed = JSON.parse(obj)
  } catch {
    return text.slice(0, TOOLCALL_UNPARSABLE_MAX_CHARS)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return text.slice(0, TOOLCALL_UNPARSABLE_MAX_CHARS)
  }
  const o = parsed as Record<string, unknown>
  const args = o['args']
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
      if (typeof v === 'string' && v.length > COMPACT_TOOLCALL_ARG_CHARS) {
        out[k] = v.slice(0, COMPACT_TOOLCALL_ARG_CHARS) + `... [${v.length - COMPACT_TOOLCALL_ARG_CHARS} chars omitted]`
      } else {
        out[k] = v
      }
    }
    o['args'] = out
  }
  return JSON.stringify(o)
}

/** True for a stub written by summarizeObservation: the mark sits in the header. */
function isCompactedStub(content: string): boolean {
  if (!content.startsWith(OBSERVATION_PREFIX)) return false
  const nl = content.indexOf('\n')
  const headEnd = content.indexOf(':', OBSERVATION_PREFIX.length)
  const head = content.slice(0, headEnd >= 0 && (nl < 0 || headEnd < nl) ? headEnd : (nl >= 0 ? nl : content.length))
  return head.endsWith(` ${COMPACTED_MARK}`)
}

/**
 * Row 29 (plan 2.6 item 6): the indices stage 1 of compactMessages would
 * stub, with the same rule and the same result: above the COMPACT_THRESHOLD
 * of usable, the observations after the protected head that do not already
 * carry the stub mark, minus the last KEEP_FULL_OBSERVATIONS of them; at or
 * below the threshold (or nothing left to stub) the empty list. compactMessages
 * runs its stage 1 through this function, so the two can never disagree.
 * Pure and synchronous like the rest of the module.
 */
export function observationsToStub(
  messages: ChatMessage[],
  opts: { protectedHead: number; budget: ContextBudget; divisor: number },
): number[] {
  const list = Array.isArray(messages) ? messages : []
  const protectedHead = Number.isFinite(opts?.protectedHead) ? Math.max(0, Math.floor(opts.protectedHead)) : 0
  const usable = opts?.budget?.usableTokens ?? 0
  const tokensBefore = estimateTokens(list, opts?.divisor, opts?.budget?.usage)
  if (tokensBefore <= COMPACT_THRESHOLD * usable) return []
  const obsIdx: number[] = []
  for (let i = protectedHead + 1; i < list.length; i++) {
    const m = list[i]
    if (m && m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(OBSERVATION_PREFIX)) obsIdx.push(i)
  }
  // already compacted = the stub HEADER carries the mark; a body that merely
  // contains the text '(compacted)' (a log, this source file) is not a stub
  const unmarked = obsIdx.filter((i) => !isCompactedStub(list[i].content))
  return unmarked.slice(0, Math.max(0, unmarked.length - KEEP_FULL_OBSERVATIONS))
}

export interface CompactResult {
  /** a new array when anything changed; the input is never mutated */
  messages: ChatMessage[]
  /** messages shortened by this call (stubbed observations and their tool calls) */
  compacted: number
  tokensBefore: number
  tokensAfter: number
  /** still above usableTokens after stage 2 */
  overBudget: boolean
}

/**
 * Plan 2.2, run by the loop before every model turn:
 * 1. at or below COMPACT_THRESHOLD of usable the input is returned unchanged;
 * 2. stage 1: indices < protectedHead + 1 (system, history, current prompt)
 *    are never touched; among the rest, all but the last KEEP_FULL_OBSERVATIONS
 *    observations that do not already carry COMPACTED_MARK are replaced by
 *    summarizeObservation, and the assistant message just before each compacted
 *    observation by summarizeToolCall;
 * 3. stage 2: while the estimate is still above usableTokens, the kept
 *    observations are cut to STAGE2_OBSERVATION_CHARS with the truncate marker;
 * 4. still above -> overBudget, and the loop ends the run the way the other
 *    terminal non-fatal paths do.
 * Pure: the output is a function of the input only (no clock, no randomness);
 * compacting an already compacted array changes nothing.
 */
export function compactMessages(
  messages: ChatMessage[],
  opts: { protectedHead: number; budget: ContextBudget; divisor: number },
): CompactResult {
  const list = Array.isArray(messages) ? messages : []
  const protectedHead = Number.isFinite(opts?.protectedHead) ? Math.max(0, Math.floor(opts.protectedHead)) : 0
  const budget = opts?.budget
  const tokensBefore = estimateTokens(list, opts?.divisor, opts?.budget?.usage)
  const usable = budget?.usableTokens ?? 0
  if (tokensBefore <= COMPACT_THRESHOLD * usable) {
    // 1. unchanged: the very same array, nothing shortened
    return { messages: list, compacted: 0, tokensBefore, tokensAfter: tokensBefore, overBudget: false }
  }

  // 2. stage 1
  const out = list.slice()
  const obsIdx: number[] = []
  for (let i = protectedHead + 1; i < out.length; i++) {
    const m = out[i]
    if (m && m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(OBSERVATION_PREFIX)) obsIdx.push(i)
  }
  // row 29 (plan 2.6 item 6): the very same set observationsToStub computes;
  // stage 1 runs through it, so the two can never disagree
  const stubSet = observationsToStub(list, opts)
  let compacted = 0
  for (const i of stubSet) {
    out[i] = { role: 'user', content: summarizeObservation(out[i].content) }
    compacted++
    // the assistant message just before the observation carries the tool call
    if (i - 1 > protectedHead && out[i - 1] && out[i - 1].role === 'assistant') {
      out[i - 1] = { role: 'assistant', content: summarizeToolCall(out[i - 1].content) }
      compacted++
    }
  }

  // 3. stage 2: the kept observations, cut with the shared truncate marker
  let tokensMid = estimateTokens(out, opts?.divisor, opts?.budget?.usage)
  if (tokensMid > usable) {
    for (const i of obsIdx) {
      if (stubSet.includes(i)) continue
      const m = out[i]
      if (!m || typeof m.content !== 'string' || m.content.length <= STAGE2_OBSERVATION_CHARS) continue
      const cut = resultExcerpt(m.content, STAGE2_OBSERVATION_CHARS)
      // an observation cut by an earlier call is already at its cut form:
      // re-cutting gives the same text, which is not a shortened message
      if (cut === m.content) continue
      out[i] = { role: 'user', content: cut }
      compacted++
    }
  }

  // 4. still above usable after stage 2 -> the loop ends the run
  const tokensAfter = estimateTokens(out, opts?.divisor, opts?.budget?.usage)
  return { messages: out, compacted, tokensBefore, tokensAfter, overBudget: tokensAfter > usable }
}

/** Row 48 part 2: the budget-exhausted message names the cause (where the
    window came from: the model config, the server, or nowhere) and the fix
    (what to set when the server never reported one), never only "start a
    new session". Pure so the unit tests pin every shape. */
export function budgetExhaustedMessage(a: {
  fromConfig: boolean
  fromServer: boolean
  windowTokens: number
  providerId: string
  model: string
  tokensAfter: number
  usableTokens: number
}): string {
  const windowNote = a.fromConfig
    ? `the context window comes from your model config (${a.windowTokens} tokens)`
    : a.fromServer
      ? `the server reported a ${a.windowTokens} token context window`
      : `the server did not report a context window for ${a.providerId}/${a.model} (using the ${DEFAULT_CONTEXT_WINDOW} token fallback)`
  const fix = !a.fromConfig && !a.fromServer
    ? ` Set the context window in Settings > Connections > ${a.model}.`
    : ''
  return `Context budget exhausted: ${windowNote}; the conversation no longer fits (${a.tokensAfter} of ${a.usableTokens} usable tokens).${fix} Start a new session or attach fewer files.`
}