/* ============================================================
   JSON repair for local-model replies (M3). Small local models
   answer with prose, code fences or unbalanced JSON; the loop
   needs exactly one JSON object per turn.

   Pure module: no electron, no I/O, importable from
   scripts/test-guards.mjs.
   ============================================================ */
import type { AllowedToolName } from '../../shared/contracts/agent'
import type { NativeToolCall } from '../../shared/contracts/providers'

export type AgentReply =
  | { kind: 'tool'; name: AllowedToolName; args: Record<string, unknown> }
  | { kind: 'answer'; text: string }

/** System message for the single repair retry (plan: one retry, then fatal). */
export const CORRECTIVE_SYSTEM_MESSAGE =
  'Your previous reply was not a single valid JSON object. ' +
  'Reply again with exactly one JSON object and nothing else - no prose, no markdown, no code fences: ' +
  'either {"tool": "<name>", "args": {...}} or {"answer": "<final text>"}. ' +
  'Do not explain, do not apologize, do not repeat the previous reply.'

/** Row 48 part 5: the system message of the ONE smaller-edits retry when a
    reply was cut by the token limit while writing a big file (the loop asks
    for edit_file chunks, and raises the agent turn tokens when the window
    allows). */
export const SMALLER_EDITS_SYSTEM_MESSAGE =
  'Your previous reply was cut off by the token limit while it was writing a large file. ' +
  'Do not write the whole file in one reply: use edit_file with small chunks (one change per call, or a few edits per call), ' +
  'or write_file with the first part of the file and continue it in the next reply. ' +
  'Reply with exactly one JSON object and nothing else.'

/** The corrective message with the reason the previous reply was rejected,
    so the model can fix that one thing instead of guessing. */
export function correctiveMessageFor(reason: string): string {
  return `${CORRECTIVE_SYSTEM_MESSAGE}\nWhy the previous reply was rejected: ${reason}`
}

/** Removes markdown code fences (```json ... ``` and bare ```). */
export function stripCodeFences(text: string): string {
  return text.replace(/```[a-zA-Z0-9_-]*[ \t]*\n?/g, '').replace(/```/g, '')
}

/**
 * First balanced JSON object in the text, string- and escape-aware.
 * Returns null when there is none or the braces never balance.
 */
export function extractFirstJsonObject(text: string): string | null {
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
    if (c === '{') {
      if (depth === 0) start = i
      depth++
    } else if (c === '}') {
      depth--
      if (depth === 0 && start >= 0) return text.slice(start, i + 1)
      if (depth < 0) return null
    }
  }
  return null
}

/**
 * Parses one model reply into a tool call or a final answer, validated
 * against the tool schema: known tool names only, and only tools the
 * allowed list carries. Row 26 (§4.3): the allowed list also carries the
 * enabled MCP tool names (mcp__<server>__<tool>), so the parameter is the
 * widened AllowedToolName, not the fixed ToolName union - the list decides,
 * a name outside it is still refused. Returns null when the reply is not
 * recoverable (the loop then sends CORRECTIVE_SYSTEM_MESSAGE and retries).
 * Row 48 part 5: this function keeps the strict contract (a JSON object or
 * null); the prose acceptance lives in parseAgentReplyWithProse below.
 */
export function parseAgentReply(text: string, allowedTools: AllowedToolName[]): AgentReply | null {
  // owner 2026-12-19: the Qwen/Hermes tag shape ('<tool_call><function=name>')
  // is a real call before any JSON object inside its parameter can be mistaken
  // for the reply
  const tagCall = parseXmlToolCall(text, allowedTools)
  if (tagCall) return tagCall
  // row 42 (part 24): extract from the reply AS IT STANDS first. The model
  // can legitimately carry ``` fences inside its answer string (a fenced
  // block in the final answer); stripping fences from the whole message
  // before parsing would eat those markers, and the answer would reach the
  // run card without them. The stripped form stays as the fallback, so
  // every reply the old order accepted still parses the same way.
  for (const candidate of [text, stripCodeFences(text)]) {
    const raw = extractFirstJsonObject(candidate)
    if (raw === null) continue
    let obj: unknown
    try {
      obj = JSON.parse(raw)
    } catch {
      continue // the next candidate
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null
    const reply = validateReplyObject(obj as Record<string, unknown>, allowedTools)
    if (reply) return reply
    return null
  }
  return null
}

/** Validates one parsed JSON object into a reply: a non-empty 'answer' wins,
    else a 'tool' name inside the allowed list with an optional object args.
    null when the object is neither (shared by parseAgentReply and
    parseAgentReplyWithProse, one definition). */
function validateReplyObject(o: Record<string, unknown>, allowedTools: AllowedToolName[]): AgentReply | null {
  if (typeof o['answer'] === 'string' && (o['answer'] as string).trim().length > 0) {
    return { kind: 'answer', text: o['answer'] as string }
  }
  // row 52: the native function-call shape some models fall back to
  // ({"name": "<tool>", "arguments": {...}}, arguments also as a JSON
  // string, as in a Qwen <tool_call> tag) is the same call; the name must
  // still be an allowed tool, so a quoted package.json never matches
  if (typeof o['tool'] !== 'string' && typeof o['name'] === 'string' && allowedTools.includes(o['name'] as AllowedToolName)) {
    let native = o['arguments'] ?? o['parameters']
    if (typeof native === 'string') {
      try { native = JSON.parse(native) } catch { return null }
    }
    if (native === null || typeof native !== 'object' || Array.isArray(native)) return null
    return { kind: 'tool', name: o['name'] as AllowedToolName, args: native as Record<string, unknown> }
  }
  const name = o['tool']
  if (typeof name !== 'string') return null
  if (!allowedTools.includes(name as AllowedToolName)) return null
  const args = o['args']
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) return null
  return { kind: 'tool', name: name as AllowedToolName, args: (args ?? {}) as Record<string, unknown> }
}

/* ---------------- row 48 part 5: the prose acceptance ---------------- */

/** All balanced top-level JSON objects in the text, in order, string- and
    escape-aware (the extractFirstJsonObject scan, collecting every object:
    text before/after the first object and a second object both stay).
    Pure: no I/O, no electron. */
export function extractAllJsonObjects(text: string): string[] {
  const out: string[] = []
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
    if (c === '{') {
      if (depth === 0) start = i
      depth++
    } else if (c === '}') {
      depth--
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1))
        start = -1
      }
      if (depth < 0) break
    }
  }
  return out
}

export type ProseParse =
  | { kind: 'reply'; reply: AgentReply }
  /** No JSON object at all and no tool/answer attempt marker: the text IS
      the final answer (row 48 part 5: the prose follow-up that used to die
      on 'not a single valid JSON object'). */
  | { kind: 'prose'; text: string }
  /** A tool-call or answer attempt that did not parse or validate: the only
      shape that keeps the repair retry (row 48 part 5). */
  | { kind: 'broken' }

/** An attempted call the model started but did not complete: '{"tool"' or
    '{"answer"' in any whitespace form, broken or not. Review row 48 (F5):
    also the other shapes a tool call arrives in - a "tool" key that is not
    the first one ('{"args": {...}, "tool": "write_file"'), the native
    function-call shape ('{"name": "write_file", "arguments": ...}') and the
    Qwen/Hermes tag ('<tool_call>', '<function=') - so a broken call keeps the
    repair retry instead of becoming a 'final answer' of raw JSON. A bare
    '{"name": ...}' (a package.json quoted in prose) is NOT an attempt.
    Row 52: the XML call shape ('<invoke name="list_files">', '<function_calls>')
    a model may fall back to is an attempt too (seen live with qwen4: the
    reply carried an invented tool result after it and ended the run). */
/** DeepSeek writes its native tool calls as text with DSML-prefixed tags
    ('<\uFF5CDSML\uFF5Cinvoke name="list_files">', seen live on Windows,
    2026-12-16); some builds print ASCII bars instead. Both prefixes are
    dropped so the tags read as plain '<invoke>' / '<parameter>'. */
export function normalizeDsml(text: string): string {
  return text.replace(/<(\/?)\s*(?:[\uFF5C|]\s*)+DSML\s*(?:[\uFF5C|]\s*)+/g, '<$1')
}

/** The first '<invoke name="tool">' block with its '<parameter name="k">'
    children, as a tool call. A parameter marked string="true" is taken
    verbatim; any other value is parsed as JSON when it parses (string="false"
    in DSML), else kept as text. A single 'args' parameter holding an object
    is the args themselves (the shape seen live). null when there is no
    invoke block or the tool is not allowed. */
export function parseXmlInvoke(text: string, allowedTools: AllowedToolName[]): AgentReply | null {
  const t = normalizeDsml(text)
  const m = /<invoke\s+name\s*=\s*"([^"]+)"\s*>([\s\S]*?)(?:<\/invoke>|$)/.exec(t)
  if (!m) return null
  const name = m[1].trim()
  if (!allowedTools.includes(name as AllowedToolName)) return null
  const args: Record<string, unknown> = {}
  // a parameter ends at its closing tag, or (seen live: DeepSeek left it
  // open) at the next parameter, the closing invoke or the end of the text
  const pre = /<parameter\s+name\s*=\s*"([^"]+)"([^>]*)>([\s\S]*?)(?:<\/parameter>|(?=<parameter\s)|(?=<\/invoke>)|$)/g
  let p: RegExpExecArray | null
  while ((p = pre.exec(m[2])) !== null) {
    const key = p[1].trim()
    const verbatim = /string\s*=\s*"true"/.test(p[2])
    const raw = p[3]
    let value: unknown = raw
    if (!verbatim) {
      try { value = JSON.parse(raw.trim()) } catch { value = raw }
    }
    args[key] = value
  }
  const keys = Object.keys(args)
  if (keys.length === 1 && keys[0] === 'args' && args['args'] !== null && typeof args['args'] === 'object' && !Array.isArray(args['args'])) {
    return { kind: 'tool', name: name as AllowedToolName, args: args['args'] as Record<string, unknown> }
  }
  return { kind: 'tool', name: name as AllowedToolName, args }
}

/** The Qwen/Hermes tag shape ('<tool_call><function=write_file><parameter=path>
    mars.html</parameter ... </function></tool_call>', seen live on Strata with
    qwen4) as a tool call: the parameter values stay verbatim text unless they
    parse as JSON (an offset), like parseXmlInvoke. null when there is no tag
    block or the tool is not allowed. */
export function parseXmlToolCall(text: string, allowedTools: AllowedToolName[]): AgentReply | null {
  const m = /<tool_call>\s*<function\s*=\s*([\w.-]+)\s*>([\s\S]*?)(?:<\/function>|$)/.exec(text)
  if (!m) return null
  const name = m[1].trim()
  if (!allowedTools.includes(name as AllowedToolName)) return null
  const args: Record<string, unknown> = {}
  const pre = /<parameter\s*=\s*([\w.-]+)\s*>([\s\S]*?)(?:<\/parameter>|(?=<parameter\s)|(?=<\/function>)|$)/g
  let p: RegExpExecArray | null
  while ((p = pre.exec(m[2])) !== null) {
    const raw = p[2]
    let value: unknown = raw
    try { value = JSON.parse(raw.trim()) } catch { value = raw }
    args[p[1].trim()] = value
  }
  return { kind: 'tool', name: name as AllowedToolName, args }
}

const ATTEMPT_RE = /\{\s*"(tool|answer)"\s*:|[{,]\s*"tool"\s*:\s*"|\{\s*"name"\s*:\s*"[^"]*"\s*,\s*"(arguments|args|parameters)"\s*:|<tool_call>|<function=|<invoke\s+name=|<function_calls>/

/**
 * Row 48 part 5: the parse the loop's turn decision uses. Order:
 * 1. every balanced object of both candidates (as it stands, then fence-
 *    stripped) is parsed; the FIRST one that validates as a tool call (name
 *    inside allowedTools) or a non-empty answer wins - text before/after it
 *    and further objects are ignored (R26: the first complete tool object).
 * 2. no valid object but an attempt marker ('{"tool"' / '{"answer"'): broken
 *    - the repair retry fires, and a second failure is the fatal error.
 * 3. no JSON object at all and no marker: prose - the trimmed text is the
 *    final answer (as if {"answer": text}).
 * An empty text is broken: a retry can still produce a real reply.
 */
export function parseAgentReplyWithProse(text: string, allowedTools: AllowedToolName[]): ProseParse {
  // 0.1.3: the XML call shape (DeepSeek's DSML tags, Anthropic-style
  // <invoke>) is read as a real call before any JSON object inside it
  // (the parameter value) can be mistaken for the reply
  const xml = parseXmlInvoke(text, allowedTools) ?? parseXmlToolCall(text, allowedTools)
  if (xml) return { kind: 'reply', reply: xml }
  for (const candidate of [text, stripCodeFences(text)]) {
    for (const raw of extractAllJsonObjects(candidate)) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        continue
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const reply = validateReplyObject(parsed as Record<string, unknown>, allowedTools)
      if (reply) return { kind: 'reply', reply }
    }
  }
  if (ATTEMPT_RE.test(normalizeDsml(text)) || ATTEMPT_RE.test(stripCodeFences(normalizeDsml(text)))) return { kind: 'broken' }
  const trimmed = text.trim()
  if (trimmed.length === 0) return { kind: 'broken' }
  return { kind: 'prose', text: trimmed }
}

/** The reason one parsed JSON object is not a valid reply, or null when it
    is. Pure and shared by diagnoseAgentReply so the repair retry can say
    what to fix. */
function diagnoseReplyObject(o: Record<string, unknown>, allowedTools: AllowedToolName[]): string | null {
  if ('answer' in o) {
    if (typeof o['answer'] !== 'string') return 'the "answer" field must be a string'
    if (o['answer'].trim().length === 0) return 'the "answer" field was empty'
    return null
  }
  if (typeof o['tool'] !== 'string' && typeof o['name'] === 'string' && ('arguments' in o || 'parameters' in o)) {
    if (!allowedTools.includes(o['name'] as AllowedToolName)) return `the tool "${o['name']}" is not available; use one of the tools listed in Available tools`
    const native = o['arguments'] ?? o['parameters']
    if (typeof native === 'string') {
      try { JSON.parse(native) } catch { return 'the "arguments" string is not valid JSON' }
    }
    if (native !== undefined && (native === null || typeof native !== 'object' || Array.isArray(native))) return '"arguments" must be a JSON object'
    return null
  }
  if ('tool' in o) {
    if (typeof o['tool'] !== 'string') return '"tool" must be a string tool name'
    if (!allowedTools.includes(o['tool'] as AllowedToolName)) return `the tool "${o['tool']}" is not available; use one of the tools listed in Available tools`
    const args = o['args']
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) return '"args" must be a JSON object'
    return null
  }
  return 'the JSON object has neither a "tool" call nor an "answer"'
}

/** The reason a native (delta.tool_calls) call is not a valid reply, or null
    when it would parse. */
export function diagnoseNativeToolCall(call: NativeToolCall, allowedTools: AllowedToolName[]): string | null {
  if (!allowedTools.includes(call.name as AllowedToolName)) return `the tool "${call.name}" is not available; use one of the tools listed in Available tools`
  const raw = call.arguments.trim()
  if (raw.length === 0) return null
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return `the native call to "${call.name}" carried arguments that are not valid JSON` }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return `the native call to "${call.name}" carried arguments that are not a JSON object`
  return null
}

/** Why a reply that decideTurn judged invalid was rejected, in one sentence
    for the repair retry, or null when the reply is in fact a valid call or
    prose (no diagnosis to give). */
export function diagnoseAgentReply(text: string, allowedTools: AllowedToolName[]): string | null {
  if (typeof text !== 'string' || text.trim().length === 0) return 'the reply was empty'
  const xml = parseXmlInvoke(text, allowedTools) ?? parseXmlToolCall(text, allowedTools)
  if (xml) return null
  if (/<invoke\s+name\s*=\s*"([^"]+)"|<function\s*=\s*([\w.-]+)/.test(normalizeDsml(text))) {
    const name = /<invoke\s+name\s*=\s*"([^"]+)"/.exec(normalizeDsml(text))?.[1] ?? /<function\s*=\s*([\w.-]+)/.exec(text)?.[1]
    if (name && !allowedTools.includes(name as AllowedToolName)) return `the XML tool call names "${name}", which is not available; use one of the tools listed in Available tools`
    return 'the XML tool call could not be parsed; send the call as one JSON object {"tool": "<name>", "args": {...}}'
  }
  let sawBalanced = false
  for (const candidate of [text, stripCodeFences(text)]) {
    for (const raw of extractAllJsonObjects(candidate)) {
      sawBalanced = true
      let parsed: unknown
      try { parsed = JSON.parse(raw) } catch { continue }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const reason = diagnoseReplyObject(parsed as Record<string, unknown>, allowedTools)
      if (reason === null) return null
      return reason
    }
  }
  if (sawBalanced) return 'the JSON object is not valid JSON (syntax error)'
  if (ATTEMPT_RE.test(normalizeDsml(text)) || ATTEMPT_RE.test(stripCodeFences(normalizeDsml(text)))) return 'the JSON object is incomplete or unbalanced (no closing })'
  return null
}