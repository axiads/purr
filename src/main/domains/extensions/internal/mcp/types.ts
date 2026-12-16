/* ============================================================
   Row 26 (extensions design §4.1-4.5): shared MCP contracts and
   the wire constants of the verified protocol shapes. The
   shapes below were read from modelcontextprotocol.io on
   2026-12-15 (§4.5); they are NOT taken from memory. Pure
   module: no electron imports, importable from the unit tests
   (scripts/test-extensions.mjs X8-X12).
   ============================================================ */

export type { McpTool, McpToolName, McpRunTool, McpServerStatus } from '../../../../../shared/mcp'
export { isMcpToolName, parseMcpToolName } from '../../../../../shared/mcp'
export type { AllowedToolName } from '../../../../../shared/contracts/agent'

/** The modern revision purr probes with (§4.5, current revision 2026-07-28). */
export const MODERN_PROTOCOL_VERSION = '2026-07-28'
/** The version purr declares in the legacy initialize request (§4.5). */
export const LEGACY_REQUEST_VERSION = '2025-11-25'
/** Legacy versions purr accepts in the initialize response (§4.5): "the
    tools surface purr uses is the same"; anything else shuts the server
    down with `unsupported protocol version <v>` in its log. */
export const ACCEPTED_LEGACY_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
/** The modern versions purr knows, for the -32022 retry (§4.5): a version
    from data.supported that purr knows; else the server is not running. */
export const PURR_KNOWN_MODERN_VERSIONS: readonly string[] = ['2026-07-28']

/** The three _meta keys of the modern probe; every later modern request
    carries the same three keys (§4.5). */
export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion'
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo'
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities'
/** The serverInfo key inside a DiscoverResult (§4.5). */
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo'

/** UnsupportedProtocolVersionError code (§4.5): modern, retry with a known
    supported version, never fall back to legacy. */
export const UNSUPPORTED_PROTOCOL_VERSION_CODE = -32022
/** The probe timeout decision (§4.5): no answer within 10 s -> legacy. */
export const PROBE_TIMEOUT_MS = 10_000
/** jsonrpc.ts: 60 s per call (§4.2). */
export const MCP_CALL_TIMEOUT_MS = 60_000
/** stdio.ts: stderr kept as a capped log, last 200 lines (§4.2). */
export const STDERR_LOG_MAX_LINES = 200
/** One logged stderr line is cut at this many characters. */
export const STDERR_LINE_MAX_CHARS = 500
/** A dropped (non JSON-RPC) stdout line is logged cut at this many chars. */
export const DROPPED_LINE_MAX_CHARS = 200
/** §4.3: results are cut at 8 KB with the marker. */
export const MCP_RESULT_MAX_CHARS = 8 * 1024
/** §4.2 shutdown: close stdin, 2 s, SIGTERM, 2 s, SIGKILL. */
export const SHUTDOWN_STDIN_CLOSE_MS = 2_000
export const SHUTDOWN_TERM_MS = 2_000
/** Pagination guard for tools/list (cursor/nextCursor, §4.2). */
export const MAX_LIST_PAGES = 100
/** A single stdout line longer than this is dropped (and logged). */
export const MAX_LINE_CHARS = 4 * 1024 * 1024

/* ---------------- the wire ---------------- */

export interface JsonRpcError {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcMessage {
  jsonrpc: '2.0'
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: JsonRpcError
}

/** True when a parsed stdout line is a JSON-RPC 2.0 message (request,
    response or notification); anything else is dropped and logged (§4.2). */
export function isJsonRpcMessage(v: unknown): v is JsonRpcMessage {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const m = v as Record<string, unknown>
  if (m['jsonrpc'] !== '2.0') return false
  if (typeof m['method'] === 'string') return true
  return m['id'] !== undefined && m['id'] !== null
}

/** The _meta object of a modern request: the exact three keys of §4.5. */
export function modernMeta(clientInfo: { name: string; version: string }, version: string): Record<string, unknown> {
  return {
    [META_PROTOCOL_VERSION]: version,
    [META_CLIENT_INFO]: { name: clientInfo.name, version: clientInfo.version },
    [META_CLIENT_CAPABILITIES]: {},
  }
}