/* ============================================================
    Row 14 (model controls design §4): the pure accumulation and
    the decision for one agent model turn. The loop feeds chunks
    here and asks what the turn produced. Pure by contract (only
    the pure jsonRepair and type imports), so scripts/test-guards.mjs
    exercises the very code the loop runs (G17, G18) without the
    electron chain loop.ts pulls in.
    ============================================================ */
import type { ChatChunk, NativeToolCall } from '../../../../shared/contracts/providers'
import type { AllowedToolName } from '../../../../shared/contracts/agent'
import { parseAgentReply, parseAgentReplyWithProse, type AgentReply } from '../../../lib/jsonRepair'

/**
 * One turn's accumulated state. `text` holds CONTENT only: reasoning
 * arrives in its own field and never joins the parsed text (G17;
 * decision 6: reasoning is display-only, never re-sent).
 */
export interface TurnState {
  text: string
  reasoning: string
  finishReason: 'stop' | 'length' | 'other' | undefined
  reasoningTokens: number | undefined
  error: string | null
  stopped: boolean
  /** Row 52: the native tool calls the adapter assembled from
      delta.tool_calls (empty when the server sent none) */
  toolCalls: NativeToolCall[]
}

export function createTurnState(): TurnState {
  return { text: '', reasoning: '', finishReason: undefined, reasoningTokens: undefined, error: null, stopped: false, toolCalls: [] }
}

/** Folds one stream chunk into the state. content -> text, reasoning ->
 *  reasoning, never mixed; the rest of the chunk fields pass through. */
export function feedTurnChunk(state: TurnState, chunk: ChatChunk): void {
  if (chunk.content) state.text += chunk.content
  if (chunk.reasoning) state.reasoning += chunk.reasoning // never state.text
  if (chunk.finishReason) state.finishReason = chunk.finishReason
  if (typeof chunk.reasoningTokens === 'number' && Number.isFinite(chunk.reasoningTokens)) state.reasoningTokens = chunk.reasoningTokens
  if (chunk.error) state.error = chunk.error
  if (chunk.stopped) state.stopped = true
  if (Array.isArray(chunk.toolCalls)) state.toolCalls.push(...chunk.toolCalls)
}

/** Row 52: purr's JSON call for one native tool call: {"tool": name, "args":
    the parsed arguments}. Arguments that do not parse to an object are kept
    as their raw text, so the reply parser refuses them (repair retry) and the
    history shows what the model sent. Empty arguments are {}. */
export function nativeCallText(call: NativeToolCall): string {
  const rawArgs = call.arguments.trim()
  if (rawArgs.length === 0) return JSON.stringify({ tool: call.name, args: {} })
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify({ tool: call.name, args: parsed })
    }
  } catch {
    /* kept raw below */
  }
  return `{"tool": ${JSON.stringify(call.name)}, "args": ${rawArgs}}`
}

/** Token numbers for the cut message; each is used only when the server
 *  reported it (never estimated: row 13 decision, reasoning tokens are
 *  reported only when the server reports them). */
export interface TurnTokens {
  evalCount?: number
  reasoningTokens?: number
  /** row 87 item 5: thinking was on for the cut turn (reasoning tokens
      reported, or the request's reasoning level not 'off') */
  thinkingOn?: boolean
}

/** The plan §4 message, with the reported numbers; a number the server did
 *  not report is left out of the sentence rather than guessed. */
export function cutMessage(tokens: TurnTokens): string {
  const fix = 'Raise "Agent turn tokens" for this model or lower the reasoning level.'
  const n = typeof tokens.evalCount === 'number' && tokens.evalCount > 0 ? tokens.evalCount : undefined
  const m = typeof tokens.reasoningTokens === 'number' && tokens.reasoningTokens > 0 ? tokens.reasoningTokens : undefined
  if (n !== undefined && m !== undefined) return `The answer was cut by the token limit (${n} tokens, ${m} of them reasoning). ${fix}`
  if (n !== undefined) return `The answer was cut by the token limit (${n} tokens). ${fix}`
  return `The answer was cut by the token limit. ${fix}`
}

/** Row 48 part 5: the TERMINAL message of a write cut - the reply ran out of
    tokens while it was writing a big file and the one smaller-edits retry did
    not fit either: 'reply cut off at N tokens' with the fix (smaller edits,
    raise the agent turn tokens). */
export function cutOffMessage(tokens: TurnTokens): string {
  const n = typeof tokens.evalCount === 'number' && tokens.evalCount > 0 ? tokens.evalCount : undefined
  const head = n !== undefined ? `The reply was cut off at ${n} tokens while writing a file.` : 'The reply was cut off while writing a file.'
  // row 87 item 5: 'cut off' is said only for a turn the server ended
  // 'length' (the decideTurn cut paths guarantee it); when thinking was on,
  // the row's sentence about the reasoning tokens' room follows
  const think = tokens.thinkingOn === true ? ' Thinking used most of the token limit; a lower reasoning level leaves more room for the file.' : ''
  return `${head} Retry with smaller edits (edit_file in chunks), or raise "Agent turn tokens" for this model.${think}`
}

/** Row 87 item 5: the write attempt was incomplete but the server ended the
    turn 'stop' - the model stopped by itself, it was NOT cut off (the row:
    'cut off' is said only for finish_reason 'length'). */
export function stoppedBeforeCompleteMessage(tokens: TurnTokens): string {
  const n = typeof tokens.evalCount === 'number' && tokens.evalCount > 0 ? tokens.evalCount : undefined
  const head = n !== undefined ? `The model stopped before the file was complete (${n} tokens).` : 'The model stopped before the file was complete.'
  return `${head} Retry, or ask for the file in smaller parts.`
}

/** Row 48 part 5: an attempt to write a big file (write_file / edit_file)
    that the token limit cut before the JSON could balance. */
const WRITE_ATTEMPT_RE = /"tool"\s*:\s*"?(write_file|edit_file)/

export type TurnDecision =
  | { kind: 'reply'; reply: AgentReply; raw: string }
  /** finishReason 'length' with no parseable JSON: the model ran out of
   *  tokens mid-answer, a corrective retry would only burn more tokens. */
  | { kind: 'cut'; message: string }
  /** Row 48 part 5: finishReason 'length' while an unparsable write_file /
   *  edit_file attempt was in flight: the loop retries ONCE asking for
   *  smaller edits with the turn tokens raised; a second cut is terminal
   *  with cutOffMessage. */
  | { kind: 'cut_write'; message: string }
  | { kind: 'invalid' }

/**
 * The plan §4 decision for one turn: parseable JSON -> reply; the turn ended
 * 'length' with no parseable JSON -> cut-by-token-limit (G18), or cut_write
 * when the attempt was a big-file write (row 48 part 5); a reply with NO
 * JSON object at all and no tool/answer attempt is prose - the final answer
 * (row 48 part 5); anything else unparseable -> invalid, the corrective
 * retry fires.
 */
export function decideTurn(state: TurnState, allowedTools: AllowedToolName[], tokens: TurnTokens = {}): TurnDecision {
  // Do not silently discard a model's surplus native calls. The corrective
  // retry asks for the supported one-call-per-turn format.
  if (state.toolCalls.length > 1) return { kind: 'invalid' }
  const parsed = parseAgentReplyWithProse(state.text, allowedTools)
  const native = state.toolCalls[0]
  // row 52: a JSON call in the content still wins; otherwise a native call
  // the server streamed in delta.tool_calls is the call (the content beside
  // it is only a preamble, never the final answer). The first call runs: the
  // loop runs one call per turn, as with purr's own JSON.
  if (parsed.kind === 'reply' && (parsed.reply.kind === 'tool' || native === undefined)) {
    return { kind: 'reply', reply: parsed.reply, raw: state.text }
  }
  if (native !== undefined) {
    const raw = nativeCallText(native)
    const reply = parseAgentReply(raw, allowedTools)
    if (reply) return { kind: 'reply', reply, raw }
    // an unknown tool or arguments that do not parse: the repair retry, not
    // the preamble as the answer (a 'length' cut keeps its own message)
    if (state.finishReason !== 'length') return { kind: 'invalid' }
  }
  if (state.finishReason === 'length') {
    // G18 stays first: a turn that ended 'length' without a complete reply
    // is the token limit's doing, whatever shape the half reply had
    if (WRITE_ATTEMPT_RE.test(state.text)) {
      return { kind: 'cut_write', message: cutOffMessage({ evalCount: tokens.evalCount, reasoningTokens: state.reasoningTokens ?? tokens.reasoningTokens }) }
    }
    return { kind: 'cut', message: cutMessage({ evalCount: tokens.evalCount, reasoningTokens: state.reasoningTokens ?? tokens.reasoningTokens }) }
  }
  // row 48 part 5: prose with no JSON object at all IS the final answer
  if (parsed.kind === 'prose') return { kind: 'reply', reply: { kind: 'answer', text: parsed.text }, raw: state.text }
  return { kind: 'invalid' }
}
/** Row 52: the message the loop sends when a short reply only announced an
    action ("I'll start by exploring the project.") and carried no tool call.
    Some OpenAI-compatible servers (Basalt, vLLM and llama.cpp with a tool
    parser) lift a model's native tool call out of the content, so the text
    purr sees is the preamble alone; without this nudge that preamble would
    end the run as its final answer. */
export const ANNOUNCE_NUDGE =
  'You described a next step but sent no tool call, so nothing ran. ' +
  'Send that tool call now as ONE JSON object {"tool": "<name>", "args": {...}}, or, if the task is complete, give the final answer.'

/** At most this many announce nudges per run (the loop's counter). */
export const MAX_ANNOUNCE_NUDGES = 2

/** Row 52: a short reply that only announces what the model is about to do.
    Pure. English plus the common Romanian forms; "Let me know ..." and a
    reply that ends with a question are real answers, never announcements. */
/** Owner 2026-12-17: a small model announced a step, then wrote the tool's
    result itself ('⚠️ update_plan: Unknown tool. Available: ...', 'OBSERVATION
    from ...') instead of sending the call; nothing ran. These lines are the
    model's own invention: purr never writes them into an answer. */
const FAKE_TOOL_RESULT_LINE = /^\s*(?:[\u26A0\uFE0F\s]*\S*\s*)?(?:[A-Za-z_][\w.-]*:\s*(?:unknown tool|no such tool|tool not found)\b.*|OBSERVATION from\b.*|TOOL ERROR:.*)$/i

/** The reply with the tool results the model wrote itself taken out. */
export function withoutFakeToolResults(text: string): { text: string; found: boolean } {
  const lines = text.split(/\r?\n/)
  const kept = lines.filter((l) => !FAKE_TOOL_RESULT_LINE.test(l))
  return { text: kept.join('\n'), found: kept.length !== lines.length }
}

export const FAKE_RESULT_NUDGE =
  'You wrote a tool result yourself, so nothing ran: tools run only when you reply with ONE JSON object {"tool": "<name>", "args": {...}} and nothing else. ' +
  'Send that tool call now, or, if the task is complete, give the final answer.'

export function isAnnouncement(text: string): boolean {
  const t = withoutFakeToolResults(text).text.trim()
  if (t.length === 0 || t.length > 300) return false
  if (t.includes('```') || t.endsWith('?')) return false
  if (/^let me know\b/i.test(t)) return false
  return /^(?:(?:ok(?:ay)?|sure|great|alright)[,.!]?\s+)?(?:(?:first|now|next)[,]?\s+)?(?:i['’]ll|i will|i am going to|i['’]m going to|let me|let['’]s|i need to|voi |o să |hai să |mai întâi )/i.test(t)
}
