/* ============================================================
   Row 26 (§4.3, §5): the audit log line. Every call is appended
   to <userData>/mcp-audit.log: time, server, tool, argument
   KEYS, ok/error - never the values, never env/headers (the
   secrets of §5 never reach a log). Pure formatter; the manager
   owns the file.
   ============================================================ */

export interface AuditEntry {
  /** ISO time; the manager stamps it, tests pin it */
  time: string
  server: string
  tool: string
  /** the argument KEYS only, never the values */
  argKeys: string[]
  ok: boolean
  error?: string | null
}

/** One audit line: `2026-12-15T10:00:00.000Z server=fix tool=echo args=text ok=true`
    or `... ok=false error=<reason>`. At most 20 keys, the error text is cut
    at 200 chars and stripped of newlines so one entry is one line. */
export function formatAuditEntry(entry: AuditEntry): string {
  // review 26 (F8): a key is model-supplied text; anything outside the
  // tool-name alphabet becomes '?' and a key is cut at 64 chars, so a key can
  // neither break the one-line format nor smuggle a long value into the log
  const keys = [...new Set(entry.argKeys.map((k) => String(k).replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 64)))]
    .sort()
    .slice(0, 20)
    .join(',')
  const ok = entry.ok ? 'ok=true' : `ok=false error=${(entry.error ?? 'unknown').replace(/\s+/g, ' ').trim().slice(0, 200)}`
  return `${entry.time} server=${entry.server} tool=${entry.tool} args=${keys} ${ok}`
}

/** Review 26 (F4): the audit reason of a failed tools/call - the error's
    class only, never the server's message (it may echo argument values). */
export function auditErrorOf(err: unknown): string {
  if (err !== null && typeof err === 'object') {
    const e = err as { name?: unknown; code?: unknown }
    if (e.name === 'JsonRpcTimeoutError') return 'timed out'
    if (e.name === 'McpError' && typeof e.code === 'number') return `JSON-RPC error ${e.code}`
    if (err instanceof Error && / was cancelled$/.test(err.message)) return 'cancelled'
  }
  return 'call failed'
}
