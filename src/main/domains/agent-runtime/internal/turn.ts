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
    // is the token limit's doing, whatever shape the half reply had. A write
    // attempt counts in the content OR in a native call the server streamed:
    // a native write_file / edit_file whose arguments were cut mid-JSON never
    // reach state.text, so its name is what marks it a cut_write.
    const nativeWrite = native !== undefined && (native.name === 'write_file' || native.name === 'edit_file')
    if (WRITE_ATTEMPT_RE.test(state.text) || nativeWrite) {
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

/** Owner 2026-12-19: a reply that claims a completed action while no tool
    call ran is a fabrication ('Done - the file has been renamed from
    solar.html to solar-new.html.' with nothing renamed): the claim patterns
    below catch the done-plus-verb and the passive-file forms. */
// owner 2026-12-19: 'written' stays out of the done+verb form: "Done - the
// file is written." is a present-tense passive the cut_write test uses as a
// harmless answer, while the fabrication reads "has been renamed"
const CLAIM_DONE_RE = /\b(?:done|finished|completed|successful?)\b[^\n]*\b(?:renamed|created|deleted|removed|moved|saved|updated|replaced|copied|appended|executed|ran)\b/i
const CLAIM_PASSIVE_RE = /\b(?:file|folder|directory|path|document|snippet)\b[^\n]{0,60}\b(?:has been|have been|was|were|is now|now)\s+(?:renamed|created|deleted|removed|moved|written|saved|updated|replaced|copied|appended)\b/i

// owner 2026-12-19: the run answered in Romanian ("Fișierul a fost
// redenumită cu succes din solar.html în solar-new.html.") with nothing
// renamed, so the claim forms cover Romanian too: the object plus an
// auxiliary (a fost / am / ai) plus a past participle of a file operation
const RO_OBJECT = '(?:fișier\\w*|folder\\w*|director\\w*|cale\\w*|document\\w*|fișă\\w*)'
const RO_VERB = '(?:redenumit\\w*|creat\\w*|șters\\w*|ștears\\w*|mutat\\w*|salvat\\w*|actualizat\\w*|înlocuit\\w*|copiat\\w*|adăugat\\w*|executat\\w*|rulat\\w*)'
const RO_CLAIM_RE = new RegExp(
  '(?:\\b(?:am|ai|a|au)\\s+' + RO_VERB + '[^\\n]{0,80}\\b' + RO_OBJECT + '|' +
  '\\b' + RO_OBJECT + '[^\\n]{0,80}(?:\\b(?:a fost|au fost|am|ai|a|au)\\s+)?\\b' + RO_VERB + ')', 'i')

// owner 2026-12-19: a denial is not a claim. "Nu am șters nimic" / "I have not
// renamed the file" contain the same verb forms as the fabrications above, so
// a claim match whose operation is negated (a negation token right before the
// match, or inside it before the verb) is not flagged.
const NEGATION_RE = /\b(?:nu|nici|niciodată|not|never|didn'?t|doesn'?t|hasn'?t|haven'?t|wasn'?t|weren'?t|isn'?t|aren'?t|can'?t|couldn'?t|shouldn'?t|won'?t)\b/i
const NEGATION_BEFORE_VERB_RE = /\b(?:nu|nici|not|never|didn'?t|hasn'?t|haven'?t|wasn'?t|weren'?t|isn'?t|aren'?t)\b[\s\S]*?\b(?:am|ai|a|au|fost|renamed|created|deleted|removed|moved|saved|updated|replaced|copied|appended|executed|ran|redenumit\w*|creat\w*|șters\w*|ștears\w*|mutat\w*|salvat\w*|actualizat\w*|înlocuit\w*|copiat\w*|adăugat\w*|executat\w*|rulat\w*)\b/i

/** True when a negation governs the claim: a negation token within the few
    words before the match, or inside the match before its operation verb. */
function claimIsNegated(text: string, start: number, match: string): boolean {
  if (NEGATION_RE.test(text.slice(Math.max(0, start - 16), start))) return true
  return NEGATION_BEFORE_VERB_RE.test(match)
}

/** True when the reply claims an action purr never ran. A negated claim (a
    denial) is not a claim. */
export function claimsUnrunAction(text: string): boolean {
  for (const re of [CLAIM_DONE_RE, CLAIM_PASSIVE_RE, RO_CLAIM_RE]) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
    let m: RegExpExecArray | null
    while ((m = g.exec(text)) !== null) {
      if (!claimIsNegated(text, m.index, m[0])) return true
      if (m.index === g.lastIndex) g.lastIndex++
    }
  }
  return false
}

// owner 2026-12-19: lexical claim forms cover the languages purr knows; the
// universal backstop is a one-word judge call for any language: the judge
// gets the request, the proposed answer and the fact that no tool call ran
export function claimJudgeMessages(userText: string, answerText: string): { system: string; user: string } {
  return {
    system: 'You are a strict verifier of one question. Answer with exactly one word: YES or NO. Nothing else.',
    user: `TOOL CALLS EXECUTED IN THE RUN: none.\nUSER REQUEST:\n${userText.slice(0, 1500)}\nPROPOSED FINAL ANSWER:\n${answerText.slice(0, 1500)}\nDoes the proposed answer claim that an action was performed, or report results that could only come from tool calls (file listings, sizes, renames), in any language?`,
  }
}

// owner 2026-12-19: the Qwen/Hermes tag shape ('<tool_call><function=name>')
// is a tool call too and must never ride the live stream, like purr's JSON
const TOOL_CALL_START_RE = /\{\s*"tool|<\s*tool_call|<\s*function\s*=/i
// a '{' or '<' tail that can still grow into a call start: held for one delta
const JSON_CANDIDATE_RE = /^\{\s*"?[A-Za-z]{0,5}$|^<[A-Za-z_=/\s]{0,12}$/

export interface StreamVerdict {
  /** the text to forward as a token delta now (empty when held or suppressed) */
  forward: string
  /** the prose before a JSON start, when the gate closes now (null otherwise) */
  clear: string | null
}

/** Live-stream gate (owner 2026-12-19): the card shows the turn as it is
    written, but a turn that turns out to be a tool-call JSON must never put
    raw JSON on the card. A '{' tail that can still grow into '{"tool' is
    held for one delta; when the JSON start lands, 'clear' carries the prose
    before it so the run resets the card to the prose, not to the fragment. */
export function createStreamGate(): (delta: string) => StreamVerdict {
  let streamed = ''
  let forwardedLen = 0
  let heldIdx = -1
  let suppressed = false
  return (delta: string): StreamVerdict => {
    if (suppressed) return { forward: '', clear: null }
    streamed += delta
    const start = TOOL_CALL_START_RE.exec(streamed)
    if (start) {
      suppressed = true
      return { forward: '', clear: streamed.slice(0, start.index) }
    }
    if (heldIdx < 0) {
      const brace = /[<{]/.exec(streamed)
      if (brace && JSON_CANDIDATE_RE.test(streamed.slice(brace.index))) {
        heldIdx = brace.index
        const out = streamed.slice(forwardedLen, brace.index)
        forwardedLen = brace.index
        return { forward: out, clear: null }
      }
    } else if (JSON_CANDIDATE_RE.test(streamed.slice(heldIdx))) {
      return { forward: '', clear: null }
    } else {
      heldIdx = -1
    }
    const out = streamed.slice(forwardedLen)
    forwardedLen = streamed.length
    return { forward: out, clear: null }
  }
}

/** True when the judge's one-word reply says the answer claims unrun work. */
export function judgeSaysClaim(replyText: string): boolean {
  const first = replyText.trim().toLowerCase().replace(/^[`*"' ]+/, '').split(/[\s.,:;]/)[0] ?? ''
  return ['yes', 'da', 'oui', 'si', 'clar', 'sigur', 'true', 'y'].includes(first)
}

export const CLAIM_NUDGE =
  'You described a completed action but sent no tool call, so nothing ran and the file system is untouched. ' +
  'Send that tool call now as ONE JSON object {"tool": "<name>", "args": {...}}, or, if the task is complete, give the final answer.'

export function isAnnouncement(text: string): boolean {
  const t = withoutFakeToolResults(text).text.trim()
  if (t.length === 0 || t.length > 300) return false
  if (t.includes('```') || t.endsWith('?')) return false
  if (/^let me know\b/i.test(t)) return false
  // owner 2026-12-19: present-continuous announcements ("I am exploring the
  // project directory... Let me check...") ended a run on the preamble: the
  // nudge only recognised the future forms, so the detector takes those too
  return /^(?:(?:ok(?:ay)?|sure|great|alright)[,.!]?\s+)?(?:(?:first|now|next)[,]?\s+)?(?:i['’]ll|i will|i am going to|i['’]m going to|(?:i am|i['’]m) (?:exploring|checking|looking|reading|scanning|inspecting|searching|running|listing|verifying|reviewing|examining)|let me|let['’]s|i need to|voi |o să |hai să |mai întâi )/i.test(t)
}
