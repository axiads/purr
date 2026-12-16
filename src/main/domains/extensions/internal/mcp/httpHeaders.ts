/* ============================================================
   Row 27 (§4.6): the pure header rules of the Streamable HTTP
   transport - the Base64 sentinel, HTTP token validation, the
   x-mcp-header tool check and the configured-header filtering.
   Built exactly from §4.6 (verified 2026-12-15); zero deps.
   Pure module: no electron imports, importable from the unit
   tests (scripts/test-extensions.mjs X13).
   ============================================================ */

/** §4.6: a response or one SSE event over 4 MB is aborted. */
export const HTTP_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
/** §4.6 resume: at most 3 resumes inside the 60 s call timeout. */
export const SSE_RESUME_MAX = 3
/** §4.6 resume: the last `retry:` value, default 1000 ms, capped at 10 s. */
export const SSE_RESUME_DEFAULT_RETRY_MS = 1000
export const SSE_RESUME_MAX_RETRY_MS = 10_000
/** §4.6 shutdown: the DELETE gets a 2 s timeout. */
export const HTTP_DELETE_TIMEOUT_MS = 2_000
/** §4.6: -32020 HeaderMismatch on tools/call -> re-list once, retry once. */
export const HEADER_MISMATCH_CODE = -32020
/** §4.6: -32020 / -32021 on the probe -> modern, "not running", no fallback. */
export const HEADER_NAME_MISMATCH_CODE = -32021

/** RFC 7230 token chars (§4.6: the x-mcp-header value must be an HTTP
    token): !#$%&'*+-.^_`|~ 0-9 A-Z a-z */
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
/** §4.6: the sentinel pattern a value that itself matches is re-encoded. */
const SENTINEL_RE = /^=\?base64\?[^?]*\?=$/

/** True when every char is plain visible ASCII (0x21-0x7E); inner spaces
    (0x20) are allowed but no leading or trailing whitespace (§4.6). */
export function isPlainVisibleAscii(v: string): boolean {
  if (v.length === 0) return false
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c === 0x20) {
      if (i === 0 || i === v.length - 1) return false
      continue
    }
    if (c < 0x21 || c > 0x7e) return false
  }
  return true
}

/** True when the value already matches the `=?base64?...?=` sentinel. */
export function isBase64Sentinel(v: string): boolean {
  return SENTINEL_RE.test(v)
}

/** §4.6: a Mcp-Name / Mcp-Param value that is not plain visible ASCII or
    that itself matches the sentinel pattern is sent as
    `=?base64?<Base64 of the UTF-8>?=`; anything else goes verbatim. */
export function encodeMcpHeaderValue(v: string): string {
  if (isPlainVisibleAscii(v) && !isBase64Sentinel(v)) return v
  return `=?base64?${Buffer.from(v, 'utf8').toString('base64')}?=`
}

/** True when the value is a non-empty HTTP token (§4.6 x-mcp-header). */
export function isHttpToken(v: string): boolean {
  return TOKEN_RE.test(v)
}

/* ---------------- x-mcp-header (§4.6, modern era) ---------------- */

export interface XHeaderMarking {
  /** the x-mcp-header value: the Mcp-Param-<value> header name part */
  header: string
  /** the property path from the root schema (top level or a chain of
      `properties` keys) */
  path: string[]
}

export interface XHeaderCheck {
  ok: boolean
  /** why the tool is dropped (names the problem, never a value) */
  reason?: string
  /** the valid markings, when ok */
  markings: XHeaderMarking[]
}

interface MarkingHit extends XHeaderMarking {
  /** the property's declared `type` (a string or a list of types) */
  propType: unknown
}

const BAD_TYPES = new Set(['number', 'object', 'array'])

function typeIsBad(type: unknown): boolean {
  if (typeof type === 'string') return BAD_TYPES.has(type)
  if (Array.isArray(type)) return type.some((t) => typeof t === 'string' && BAD_TYPES.has(t))
  return false
}

/** Counts every node of the schema that carries an `x-mcp-header` key,
    walking ALL keys (cycle-guarded): the reachability baseline. */
function countAllMarkings(node: unknown, seen: Set<object>): number {
  if (node === null || typeof node !== 'object') return 0
  if (seen.has(node as object)) return 0
  seen.add(node as object)
  if (Array.isArray(node)) {
    let n = 0
    for (const item of node) n += countAllMarkings(item, seen)
    return n
  }
  const rec = node as Record<string, unknown>
  let n = 'x-mcp-header' in rec ? 1 : 0
  for (const v of Object.values(rec)) n += countAllMarkings(v, seen)
  return n
}

/** Walks ONLY `properties` chains (§4.6: a marking is valid when it is
    reachable through a chain of `properties` keys only) collecting the
    markings and checking each one. */
function walkProperties(node: unknown, path: string[], out: MarkingHit[], seen: Set<object>): void {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return
  if (seen.has(node as object)) return
  seen.add(node as object)
  const props = (node as Record<string, unknown>)['properties']
  if (props === null || typeof props !== 'object' || Array.isArray(props)) return
  for (const [key, childRaw] of Object.entries(props as Record<string, unknown>)) {
    if (childRaw === null || typeof childRaw !== 'object' || Array.isArray(childRaw)) continue
    const child = childRaw as Record<string, unknown>
    if ('x-mcp-header' in child) {
      const hv = child['x-mcp-header']
      out.push({
        header: typeof hv === 'string' ? hv : '',
        path: [...path, key],
        propType: child['type'],
      })
    }
    // recurse into nested object properties: still a chain of `properties`
    // keys, so still reachable
    walkProperties(child, [...path, key], out, seen)
  }
}

/** §4.6: validates every x-mcp-header marking of a tool's inputSchema.
    Invalid (the tool is dropped from the list with a log line naming it):
    an empty value, a value that is not an HTTP token, a case-insensitive
    duplicate, a marking on a number/object/array property, or a marking
    not reachable through a chain of `properties` keys only. A property
    without a declared type is kept (the rule lists number/object/array
    only); its runtime value decides the header at call time. */
export function checkXHeaders(inputSchema: Record<string, unknown>): XHeaderCheck {
  const hits: MarkingHit[] = []
  walkProperties(inputSchema, [], hits, new Set())
  const total = countAllMarkings(inputSchema, new Set())
  if (total > hits.length) {
    return { ok: false, reason: 'x-mcp-header not reachable through a chain of properties keys', markings: [] }
  }
  const seenLower = new Set<string>()
  for (const hit of hits) {
    if (hit.header === '') {
      return { ok: false, reason: 'x-mcp-header empty', markings: [] }
    }
    if (!isHttpToken(hit.header)) {
      return { ok: false, reason: `x-mcp-header "${hit.header.slice(0, 64)}" is not an HTTP token`, markings: [] }
    }
    // review 27: a type list such as ["number", "null"] counts too
    if (typeIsBad(hit.propType)) {
      const t = Array.isArray(hit.propType) ? hit.propType.join('|') : String(hit.propType)
      return { ok: false, reason: `x-mcp-header on a ${t.slice(0, 64)} property`, markings: [] }
    }
    const lower = hit.header.toLowerCase()
    if (seenLower.has(lower)) {
      return { ok: false, reason: `duplicate x-mcp-header "${hit.header.slice(0, 64)}"`, markings: [] }
    }
    seenLower.add(lower)
  }
  return { ok: true, markings: hits.map((h) => ({ header: h.header, path: h.path })) }
}

/** §4.6: the argument of a marked property becomes Mcp-Param-<value>:
    string as is, integer in decimal, boolean true/false, same Base64
    rule; null or absent -> no header. Anything else (float, object,
    array) cannot be represented -> no header. */
export function formatMcpParamValue(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return encodeMcpHeaderValue(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number' && Number.isInteger(value)) return String(value)
  return null
}

/** Resolves the argument at a marking's property path inside the call
    arguments; undefined when any step is missing or not an object. */
export function resolveArgPath(args: Record<string, unknown> | undefined, path: string[]): unknown {
  let cur: unknown = args
  for (const key of path) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[key]
    if (cur === undefined) return undefined
  }
  return cur
}

/* ---------------- configured headers (§4.6) ---------------- */

/** §4.6: names that collide case-insensitively with a protocol header. */
const PROTOCOL_HEADER_NAMES: readonly string[] = [
  'accept',
  'content-type',
  'content-length',
  'host',
  'mcp-protocol-version',
  'mcp-method',
  'mcp-name',
  'mcp-session-id',
  'last-event-id',
]

/** True when a lower-cased configured header name collides with a
    protocol header (exact list or the mcp-param-* prefix). */
export function isProtocolHeaderName(lowerName: string): boolean {
  if (PROTOCOL_HEADER_NAMES.includes(lowerName)) return true
  return lowerName.startsWith('mcp-param-')
}

/** True when the value contains CR, LF or another control character
    (§4.6: the header is dropped, the key is logged). */
export function hasControlChar(v: string): boolean {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c <= 0x1f || c === 0x7f) return true
  }
  return false
}