/* ============================================================
   Row 27 (§4.6): the transport-neutral surface session.ts's
   negotiation runs on. Two implementations: the stdio line
   wiring (row 26, behaviour unchanged) and the Streamable HTTP
   transport (row 27, http.ts). Pure types only: no electron.
   ============================================================ */
import type { ShutdownTimings } from './stdio'
import type { McpTool } from './types'

export interface SessionTransport {
  /** one JSON-RPC request; rejects with McpError / JsonRpcTimeoutError /
      a transport-level error (§4.6 HTTP statuses, network failures) */
  request(
    method: string,
    params?: Record<string, unknown>,
    o?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown>
  /** fire-and-forget notification (stdio: a line; http: a POST expecting 202) */
  notify(method: string, params?: Record<string, unknown>): void
  /** a notification whose answer must hold (http legacy: notifications/
      initialized expects 202; stdio: fire-and-forget, §4.5) */
  notifyChecked(method: string, params?: Record<string, unknown>): Promise<void>
  /** http only: switch the header mode so the legacy initialize POST carries
      no protocol headers (§4.6); stdio: no-op */
  beginLegacyInitialize(): void
  /** http only: the negotiated legacy version (MCP-Protocol-Version on every
      later request, §4.6); stdio: no-op */
  setLegacyVersion(version: string): void
  /** http only: the modern era is settled (§4.6); stdio: no-op */
  setModern(): void
  /** http only: the current tool list, for the Mcp-Param-* headers (§4.6);
      stdio: no-op */
  setTools(tools: McpTool[]): void
  /** http only (§4.6, modern era): drop from the list a tool whose
      x-mcp-header marking is invalid, with a log line naming the tool; the
      stdio transport returns the list unchanged */
  dropInvalidXHeaderTools(tools: McpTool[]): McpTool[]
  /** http only: classify a failed server/discover probe (§4.6 era detection):
      'legacy' falls back to initialize, 'fatal' means the server is not
      running (the reason is the error's message), undefined means the shared
      §4.5 rules apply (-32022 -> modern retry, everything else -> legacy).
      stdio always returns undefined (the §4.5 rules are the whole story). */
  probeVerdict(err: unknown): 'legacy' | 'fatal' | undefined
  /** true while the transport can carry messages */
  alive(): boolean
  /** true once a server PROCESS exited (stdio; http has none -> false) */
  exited(): boolean
  /** the server process id (stdio; http -> null) */
  pid(): number | null
  /** the transport's capped log lines (stdio: stderr + dropped stdout) */
  logLines(): string[]
  /** abort every in-flight request (shutdown or a cancelled start) */
  abortAll(): void
  /** reject every pending request (the server died or purr shut it down) */
  closeAllPending(err: Error): void
  /** the transport shutdown (stdio: the spec process shutdown, `timings`
      overrides for the quit path; http: abort the in-flight POSTs then DELETE
      with the session id, §4.6 - timings are ignored) */
  shutdown(timings?: ShutdownTimings): Promise<void>
}