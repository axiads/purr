// Shared MCP contracts, row 26 (§4.1, §4.3): pure types and tiny pure helpers,
// importable from main, preload and renderer alike - no node or electron
// imports (the same rule src/shared/agent.ts follows).
//
// McpToolName is a template literal, NOT part of ToolName: ToolName stays the
// fixed union of the built-in tools, and the dynamic MCP names are widened in
// through AllowedToolName wherever a caller list is accepted (parseAgentReply,
// decideTurn, VerificationTracker.afterTool). The task instruction is explicit:
// widen the allowed-list type rather than casting unknown strings through
// ToolName.

/** One tool of one MCP server, as the server reports it in tools/list. */
export interface McpTool {
  /** the server's name (the `name` of its McpServerConfig) */
  server: string
  /** the tool name exactly as the server reports it */
  name: string
  description: string
  /** the tool's inputSchema, kept as the server sent it */
  inputSchema: Record<string, unknown>
  /** annotations.readOnlyHint, true only when the server says so */
  readOnlyHint: boolean
}

/** The full name the agent sees and calls: mcp__<server>__<tool>. */
export type McpToolName = `mcp__${string}__${string}`

// AllowedToolName (= ToolName | McpToolName) is declared in agent.ts, which
// owns the ToolName union; this file must stay import-free of agent.ts to
// avoid a cycle (agent.ts imports McpToolName from here).

/** A server-reported tool name is usable when it is 1-128 chars without
    whitespace, quotes, backslashes or control characters: Unicode names
    (café) stay allowed, but nothing that can break the prompt line or the
    JSON built from it. Names outside it are dropped at tools/list. */
export const MCP_TOOL_NAME_RE = /^(?:[^\s"\\\u0000-\u001F\u007F]){1,128}$/

export function isValidMcpToolName(name: unknown): name is string {
  return typeof name === 'string' && MCP_TOOL_NAME_RE.test(name)
}

/** True when `name` is an MCP tool name (mcp__<server>__<tool>). */
export function isMcpToolName(name: string): name is McpToolName {
  return typeof name === 'string' && name.startsWith('mcp__') && name.length > 'mcp____'.length
}

/** decision 6 (§4.5): the confirmation of an MCP call is INDEPENDENT of
    settings.confirmDestructive - turning that setting off does not skip it;
    only a trusted server with readOnlyHint true does. */
export function mcpNeedsConfirm(trusted: boolean, readOnlyHint: boolean): boolean {
  return !(trusted && readOnlyHint)
}

/**
 * Splits an MCP tool name into its parts. Returns null when the name is not a
 * valid mcp__<server>__<tool> name (server and tool both non-empty). The
 * first "__" after "mcp__" splits server from tool; the tool part may
 * contain "__".
 */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!isMcpToolName(name)) return null
  const rest = name.slice('mcp__'.length)
  const idx = rest.indexOf('__')
  if (idx <= 0 || idx + 2 >= rest.length) return null
  const server = rest.slice(0, idx)
  const tool = rest.slice(idx + 2)
  // review 26 (F6): a server name is [a-z0-9-] (no '_'), so the first '__'
  // always ends it; the tool part may itself contain '__' (the MCP tool-name
  // alphabet allows underscores), and the confirm box must still name it
  if (!server || !tool) return null
  return { server, tool }
}

/** What one enabled MCP tool contributes to a run (main-side, but typed here
 *  because the loop, prompts and the settings UI all read it). */
export interface McpRunTool {
  /** the full name the agent calls: mcp__<server>__<tool> */
  name: McpToolName
  /** the server config name */
  server: string
  /** the tool name as the server reports it */
  tool: string
  description: string
  inputSchema: Record<string, unknown>
  readOnlyHint: boolean
  /** whether the server config is marked trusted in settings */
  trusted: boolean
}

/** One server's row of the settings "mcp servers" block (main -> renderer). */
export interface McpServerStatus {
  id: string
  name: string
  transport: string
  enabled: boolean
  trusted: boolean
  /** true while a live session exists and the handshake succeeded */
  connected: boolean
  /** why the session is down or was never started, null while connected */
  error: string | null
  /** the era once negotiated: 'modern' | 'legacy' | null */
  era: string | null
  tools: { name: string; description: string; readOnlyHint: boolean }[]
  /** the capped stderr log (last 200 lines) plus dropped stdout lines */
  log: string[]
}