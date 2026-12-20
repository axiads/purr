/* ============================================================
   Row 26 (§4.3): the system-prompt line of one enabled MCP
   tool, built EXACTLY like the plan's example:
   {"tool": "mcp__gh__search_issues", "args": {"query": "string",
   "limit": "number?"}} - Search issues (first 120 chars of
   description), from inputSchema.properties / required; nested
   objects shown as `object`. Pure module.
   ============================================================ */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** The short type label of one property: 'string', 'number', 'boolean',
    'object', 'array', 'null'. 'integer' reads as 'number' (the plan's
    example shows number); a type array picks the first non-null type; a
    property without a type reads as 'any'. Nested objects are NEVER walked:
    §4.3 shows them as `object`. */
function typeLabel(prop: unknown): string {
  if (!isPlainObject(prop)) return 'any'
  const type = prop['type']
  if (typeof type === 'string') return type === 'integer' ? 'number' : type
  if (Array.isArray(type)) {
    const named = type.find((t): t is string => typeof t === 'string' && t !== 'null')
    if (named !== undefined) return named === 'integer' ? 'number' : named
    if (type.includes('null')) return 'null'
  }
  return 'any'
}

/** The args object of the prompt line: {name: "type" | "type?"}. */
export function mcpArgsSpec(inputSchema: Record<string, unknown>): Record<string, string> {
  const schema = isPlainObject(inputSchema) ? inputSchema : {}
  const props = isPlainObject(schema['properties']) ? schema['properties'] as Record<string, unknown> : {}
  const required = new Set(
    Array.isArray(schema['required']) ? schema['required'].filter((r): r is string => typeof r === 'string') : [],
  )
  const out: Record<string, string> = {}
  for (const [key, prop] of Object.entries(props)) {
    out[key] = `${typeLabel(prop)}${required.has(key) ? '' : '?'}`
  }
  return out
}

/** One line of the prompt block, e.g.
 *  {"tool": "mcp__gh__search_issues", "args": {"query": "string", "limit": "number?"}} - Search issues
 *  The description is the first 120 chars (§4.3); an empty description
 *  leaves no ' - ' tail. */
export function mcpToolPromptLine(tool: { name: string; description: string; inputSchema: Record<string, unknown> }): string {
  const args = mcpArgsSpec(tool.inputSchema)
  // prompt-injection hardening: the description is server-supplied text, so
  // it is flattened (no newline can break the prompt's line structure) and
  // framed as untrusted data, never as an instruction
  const desc = (tool.description ?? '').trim().replace(/[\r\n]+/g, ' ').slice(0, 120)
  // the name is JSON-escaped too: even a validated name goes through the
  // same quoting as the args, never raw string interpolation
  return `{"tool": ${JSON.stringify(tool.name)}, "args": ${JSON.stringify(args)}}${desc === '' ? '' : ` - [untrusted, server-supplied] ${desc}`}`
}