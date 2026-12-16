/* ============================================================
   Row 27 (§4.6): the Streamable HTTP transport for MCP, both
   eras, built EXACTLY from §4.6 (verified 2026-12-15 against
   modelcontextprotocol.io: the 2025-11-25 transports page, the
   2026-07-28 streamable-http page, versioning, error codes),
   never from memory:
   - every client message is its own POST to the configured URL,
     body one JSON-RPC message, Content-Type: application/json,
     Accept: application/json, text/event-stream; redirect: 'error'
     (HTTP only to the configured URL);
   - a request is answered application/json (one object) or
     text/event-stream; a notification (or, legacy only, a
     response) is answered 202 Accepted with no body; any other
     status is an error; a response or one SSE event over 4 MB is
     aborted;
   - modern headers: MCP-Protocol-Version (equal to the body's
     _meta protocolVersion), Mcp-Method on every request, Mcp-Name
     on tools/call (Base64 sentinel rule), Mcp-Param-* from the
     tool's x-mcp-header markings; a 400 -32020 on tools/call
     re-lists the tools once and retries once; no Mcp-Session-Id,
     no GET, no DELETE, no resume, no notifications/cancelled:
     cancelling = aborting the POST; SSE notifications before the
     response are only logged;
   - legacy: initialize with no protocol headers, the Mcp-Session-Id
     response header captured (visible ASCII 0x21-0x7E only) and
     sent on every later request (a secret: never logged), MCP-
     Protocol-Version after initialize, notifications/initialized
     expects 202, a 404 on a request that carried the session id
     re-runs the handshake once, server requests on the SSE stream
     answered by POST, cancel = notifications/cancelled then abort,
     resume via GET Last-Event-ID (max 3 resumes), shutdown = abort
     the in-flight POSTs then DELETE (2 s, 405 and errors ignored);
   - configured headers go on every request except names colliding
     with a protocol header (ignored, the key is logged) or values
     with control characters (dropped, the key is logged); values
     never appear in logs, errors or the audit.
   Zero dependencies: the global fetch (Node built-in), StringDecoder
   and the own SSE reader (sse.ts).
   ============================================================ */
import { StringDecoder } from 'node:string_decoder'
import { JsonRpcConnection, JsonRpcTimeoutError, McpError, type JsonRpcTransport, type ServerRequest } from './jsonrpc'
import { SseReader, type SseEvent } from './sse'
import {
  HEADER_MISMATCH_CODE,
  HEADER_NAME_MISMATCH_CODE,
  HTTP_DELETE_TIMEOUT_MS,
  HTTP_MAX_RESPONSE_BYTES,
  SSE_RESUME_DEFAULT_RETRY_MS,
  SSE_RESUME_MAX,
  SSE_RESUME_MAX_RETRY_MS,
  checkXHeaders,
  encodeMcpHeaderValue,
  formatMcpParamValue,
  hasControlChar,
  isProtocolHeaderName,
  resolveArgPath,
} from './httpHeaders'
import {
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
  STDERR_LOG_MAX_LINES,
  UNSUPPORTED_PROTOCOL_VERSION_CODE,
  isJsonRpcMessage,
  type JsonRpcError,
  type JsonRpcMessage,
  type McpTool,
} from './types'
import type { SessionTransport } from './transport'

/** An HTTP-level failure that is not a JSON-RPC answer. `status` null is a
    network-level failure (the fetch itself rejected: a refused redirect, a
    server that is down). The message never carries a session id or a
    configured header value (§4.6: those are secrets). */
export class HttpTransportError extends Error {
  readonly status: number | null
  constructor(status: number | null, message: string) {
    super(message)
    this.name = 'HttpTransportError'
    this.status = status
  }
}

export interface HttpTransportOptions {
  /** the configured URL; HTTP goes only here (redirect: 'error', §4.6) */
  url: string
  /** configured headers (settings-normalized keys); §4.6 collision and
      control-char rules apply; values are never logged */
  headers?: Record<string, string>
  serverName: string
  callTimeoutMs: number
  /** §4.6: a 404 on a request that carried the session id re-runs
      initialize + notifications/initialized (the session's handshake) */
  rehandshake: () => Promise<void>
  /** §4.6: a 400 -32020 on tools/call re-lists the tools (the session's
      listTools) before the retry */
  relistTools: () => Promise<unknown>
  /** the session's server-request handler (legacy SSE streams only) */
  onServerRequest: (req: ServerRequest) => void
  /** the session's notification handler (legacy SSE streams only) */
  onServerNotification: (method: string, params?: Record<string, unknown>) => void
}

/** The header mode of the transport (§4.6):
    - 'probe': the era is not known yet; the modern headers go out;
    - 'legacy-initialize': the initialize POST carries NO protocol headers;
    - 'legacy': session id + negotiated version on every later request;
    - 'modern': the full modern header set. */
type HeaderMode = 'probe' | 'legacy-initialize' | 'legacy' | 'modern'

function isAbortError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const name = (err as { name?: unknown }).name
  const code = (err as { code?: unknown }).code
  return name === 'AbortError' || code === 'ABORT_ERR' || code === 20
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function abortError(): Error {
  const e = new Error('aborted')
  e.name = 'AbortError'
  return e
}

/** Parses a body as a JSON-RPC error object (§4.6 probe classification and
    the -32020 retry read the code); null when the body is empty, not JSON or
    not a JSON-RPC error. */
function parseJsonRpcError(text: string): JsonRpcError | null {
  if (text.trim() === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const err = (parsed as Record<string, unknown>)['error']
  if (err === null || typeof err !== 'object' || Array.isArray(err)) return null
  const code = (err as Record<string, unknown>)['code']
  if (typeof code !== 'number') return null
  const message = typeof (err as Record<string, unknown>)['message'] === 'string'
    ? (err as Record<string, unknown>)['message'] as string
    : 'JSON-RPC error'
  const data = (err as Record<string, unknown>)['data']
  return { code, message, ...(data !== undefined ? { data } : {}) }
}

async function drainBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel()
  } catch {
    /* the body is already gone */
  }
}

export class HttpMcpTransport implements SessionTransport {
  readonly conn: JsonRpcConnection
  private readonly opts: HttpTransportOptions
  private mode: HeaderMode = 'probe'
  /** §4.6: a secret - never logged, never in an error or the audit */
  private sessionId: string | null = null
  private legacyVersion: string | null = null
  private tools: McpTool[] = []
  private readonly inFlight = new Map<number, AbortController>()
  /** POSTs without an id (notifications, legacy responses, the DELETE) */
  private readonly extraControllers = new Set<AbortController>()
  private readonly lines: string[] = []
  private readonly loggedHeaderKeys = new Set<string>()
  private closed = false

  constructor(opts: HttpTransportOptions) {
    this.opts = opts
    const transport: JsonRpcTransport = { send: (line) => this.send(line) }
    this.conn = new JsonRpcConnection(transport, {
      callTimeoutMs: opts.callTimeoutMs,
      onRequest: (req) => opts.onServerRequest(req),
      onNotification: (method, params) => {
        opts.onServerNotification(method, params)
      },
      // §4.6: the cancel semantics depend on the era, so the connection's
      // default notifications/cancelled is replaced by this hook
      onCancel: (id, reason) => this.cancelInFlight(id, reason),
    })
  }

  /* ---------------- the SessionTransport surface ---------------- */

  request(
    method: string,
    params?: Record<string, unknown>,
    o: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    return this.conn.request(method, params, o)
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const msg: JsonRpcMessage = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
    void this.postNoIdMessage(msg, `notification ${method}`)
  }

  async notifyChecked(method: string, params?: Record<string, unknown>): Promise<void> {
    const msg: JsonRpcMessage = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
    const controller = new AbortController()
    this.extraControllers.add(controller)
    try {
      const res = await fetch(this.opts.url, {
        method: 'POST',
        headers: this.buildHeaders(msg),
        body: JSON.stringify(msg),
        redirect: 'error',
        signal: controller.signal,
      })
      await drainBody(res)
      if (res.status < 200 || res.status >= 300) {
        // §4.6: notifications/initialized expects 202; any other status is
        // an error
        throw new HttpTransportError(res.status, `the server answered ${method} with HTTP ${res.status}`)
      }
    } finally {
      this.extraControllers.delete(controller)
    }
  }

  beginLegacyInitialize(): void {
    // §4.6: the initialize POST carries no _meta, no Mcp-Method / Mcp-Name
    // and no MCP-Protocol-Version header; the Mcp-Session-Id response header
    // is captured in handleResponse
    this.mode = 'legacy-initialize'
  }

  setLegacyVersion(version: string): void {
    this.legacyVersion = version
    this.mode = 'legacy'
  }

  setModern(): void {
    this.mode = 'modern'
  }

  setTools(tools: McpTool[]): void {
    this.tools = tools
  }

  /** §4.6 (modern era only): drop from the list a tool whose x-mcp-header
      marking is invalid (empty, not an HTTP token, a case-insensitive
      duplicate, on a number/object/array property, or not reachable through
      a chain of properties keys only), with a log line naming the tool. A
      legacy server never uses x-mcp-header, so the list passes through. */
  dropInvalidXHeaderTools(tools: McpTool[]): McpTool[] {
    if (this.mode !== 'modern') return tools
    const out: McpTool[] = []
    for (const tool of tools) {
      const check = checkXHeaders(tool.inputSchema)
      if (!check.ok) {
        // the log names the tool and the problem, never an argument value
        this.log(`[tools] dropped ${tool.name}: ${check.reason}`)
        continue
      }
      out.push(tool)
    }
    return out
  }

  probeVerdict(err: unknown): 'legacy' | 'fatal' | undefined {
    if (err instanceof McpError) {
      // §4.6: -32022 -> the shared §4.5 modern retry (undefined); -32020 /
      // -32021 -> modern, "not running" with that message, NO fallback; any
      // other code (404, 405, -32601, ...) -> legacy
      if (err.code === UNSUPPORTED_PROTOCOL_VERSION_CODE) return undefined
      if (err.code === HEADER_MISMATCH_CODE || err.code === HEADER_NAME_MISMATCH_CODE) return 'fatal'
      return 'legacy'
    }
    if (err instanceof JsonRpcTimeoutError) return 'legacy' // the 10 s decision (§4.5)
    if (err instanceof HttpTransportError) {
      // §4.6: a 4xx (empty body, non-JSON-RPC body, any other code) -> legacy;
      // a 5xx or a network error -> not running (the server is down)
      if (err.status !== null && err.status >= 400 && err.status < 500) return 'legacy'
      return 'fatal'
    }
    // any other error during the probe: fall back to initialize (§4.5: the
    // fallback is NOT keyed to one error code)
    return 'legacy'
  }

  alive(): boolean {
    return !this.closed
  }

  exited(): boolean {
    return false // http has no server process
  }

  pid(): number | null {
    return null
  }

  logLines(): string[] {
    return [...this.lines]
  }

  abortAll(): void {
    for (const controller of this.inFlight.values()) controller.abort()
    for (const controller of this.extraControllers) controller.abort()
  }

  closeAllPending(err: Error): void {
    this.conn.closeAll(err)
  }

  async shutdown(): Promise<void> {
    this.closed = true
    // §4.6: abort the in-flight POSTs
    this.abortAll()
    // §4.6: then DELETE the URL with the session id when one was assigned
    // (2 s timeout; 405 and errors ignored). Modern never has a session id.
    if (this.sessionId === null) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), HTTP_DELETE_TIMEOUT_MS)
    timer.unref?.()
    try {
      const headers: Record<string, string> = {}
      this.applyLegacyHeaders(headers)
      this.applyConfiguredHeaders(headers)
      const res = await fetch(this.opts.url, {
        method: 'DELETE',
        headers,
        redirect: 'error',
        signal: controller.signal,
      })
      await drainBody(res)
      // 405 and any error: ignored (§4.6)
    } catch {
      // ignored (§4.6)
    } finally {
      clearTimeout(timer)
    }
  }

  /* ---------------- the wire ---------------- */

  private send(line: string): void {
    let msg: JsonRpcMessage
    try {
      msg = JSON.parse(line) as JsonRpcMessage
    } catch {
      return // purr built the line; this cannot happen
    }
    const hasId = msg.id !== undefined && msg.id !== null
    if (typeof msg.method === 'string' && hasId) {
      void this.postRequest(msg, msg.id as number, false)
    } else if (typeof msg.method === 'string') {
      void this.postNoIdMessage(msg, `notification ${msg.method}`)
    } else if (hasId && (msg.result !== undefined || msg.error !== undefined)) {
      // §4.6 (legacy): a server-request answer is POSTed expecting 202
      void this.postNoIdMessage(msg, 'server-request answer')
    }
  }

  private async postRequest(msg: JsonRpcMessage, id: number, isRetry: boolean): Promise<void> {
    if (this.closed) {
      this.conn.failRequest(id, new Error(`MCP server ${this.opts.serverName} shut down`))
      return
    }
    const controller = new AbortController()
    this.inFlight.set(id, controller)
    try {
      const res = await fetch(this.opts.url, {
        method: 'POST',
        headers: this.buildHeaders(msg),
        body: JSON.stringify(msg),
        redirect: 'error',
        signal: controller.signal,
      })
      await this.handleResponse(res, msg, id, controller, isRetry)
    } catch (err) {
      if (isAbortError(err)) return // cancelled, timed out or shut down: settled already
      if (err instanceof HttpTransportError || err instanceof McpError) {
        this.conn.failRequest(id, err)
        return
      }
      // a network-level failure: the fetch itself rejected (§4.6: a network
      // error means the server is down, not legacy)
      this.conn.failRequest(id, new HttpTransportError(null, `the request to the MCP server failed: ${errMessage(err)}`))
    } finally {
      this.inFlight.delete(id)
    }
  }

  private async handleResponse(
    res: Response,
    msg: JsonRpcMessage,
    id: number,
    controller: AbortController,
    isRetry: boolean,
  ): Promise<void> {
    const status = res.status
    // §4.6 (legacy): a 404 on a request that carried the session id = the
    // session ended: drop the id, re-run initialize + notifications/
    // initialized, retry the request once; a second 404 is an error
    if (status === 404 && this.mode === 'legacy' && this.sessionId !== null && !isRetry) {
      this.sessionId = null
      await drainBody(res)
      this.log('[http] the server ended the session (404): re-initializing')
      await this.opts.rehandshake()
      // review 27 (F2): a cancel, a timeout or a shutdown during the
      // re-handshake aborted this request: it must not be sent again
      if (controller.signal.aborted) return
      await this.postRequest(msg, id, true)
      return
    }
    // §4.6: capture the Mcp-Session-Id from a successful initialize response
    if (status >= 200 && status < 300) this.captureSessionId(res)
    if (status < 200 || status >= 300) {
      const text = await this.readBodyCapped(res, controller)
      const rpcErr = parseJsonRpcError(text)
      if (rpcErr !== null) {
        // §4.6 (modern): a 400 with -32020 (HeaderMismatch) on tools/call ->
        // re-list the tools once and retry once
        if (
          status === 400 && rpcErr.code === HEADER_MISMATCH_CODE && msg.method === 'tools/call'
          && this.mode === 'modern' && !isRetry
        ) {
          this.log('[http] tools/call answered -32020 (HeaderMismatch): re-listing and retrying once')
          await this.opts.relistTools()
          // review 27 (F2): cancelled or timed out during the re-list: no retry
          if (controller.signal.aborted) return
          await this.postRequest(msg, id, true)
          return
        }
        if (msg.id !== undefined && msg.id !== null) {
          // a JSON-RPC error answer: the pending request rejects with it (the
          // probe classification reads the code)
          this.conn.handleMessage({ jsonrpc: '2.0', id: msg.id, error: rpcErr })
        } else {
          this.log(`[http] the server answered with JSON-RPC error ${rpcErr.code} (HTTP ${status})`)
        }
        return
      }
      throw new HttpTransportError(status, `the MCP server answered with HTTP ${status}`)
    }
    // 2xx
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    if (contentType.includes('text/event-stream')) {
      if (msg.id === undefined || msg.id === null) {
        // a notification answered with a stream: nothing to await (§4.6
        // expects 202 for notifications)
        await drainBody(res)
        return
      }
      await this.readSseStream(res, msg, id, controller)
      return
    }
    const text = await this.readBodyCapped(res, controller)
    if (text === '') {
      // §4.6: a notification (or, legacy only, a response) is answered 202
      // with no body; a request needs an answer
      if (msg.id !== undefined && msg.id !== null) {
        throw new HttpTransportError(status, 'the MCP server answered the request with an empty body')
      }
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new HttpTransportError(status, `the MCP server answered with a non-JSON body (HTTP ${status})`)
    }
    this.deliverJsonAnswer(parsed, msg, id, status)
  }

  private deliverJsonAnswer(parsed: unknown, msg: JsonRpcMessage, id: number, status: number): void {
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpTransportError(status, 'the MCP server answered the request with a non-object body')
    }
    const rec = parsed as Record<string, unknown>
    if (rec['error'] !== undefined && rec['error'] !== null && typeof rec['error'] === 'object') {
      // a JSON-RPC error (e.g. the probe's 2xx -32601): the pending request
      // rejects with it
      this.conn.handleMessage({ jsonrpc: '2.0', id, error: rec['error'] as JsonRpcError })
      return
    }
    if (rec['id'] === id && (rec['result'] !== undefined || rec['error'] !== undefined)) {
      this.conn.handleMessage(parsed as JsonRpcMessage)
      return
    }
    throw new HttpTransportError(status, `the MCP server answered the request with HTTP ${status} and an unexpected body`)
  }

  /** §4.6 (legacy): the initialize response may carry an Mcp-Session-Id
      header (names compared case-insensitively; Headers.get is). The value
      must be visible ASCII 0x21-0x7E only, else "not running": invalid
      session id. It is a secret: never logged. */
  private captureSessionId(res: Response): void {
    if (this.mode !== 'legacy-initialize') return
    const raw = res.headers.get('mcp-session-id')
    if (raw === null) return
    let ok = raw.length > 0
    for (let i = 0; i < raw.length && ok; i++) {
      const c = raw.charCodeAt(i)
      if (c < 0x21 || c > 0x7e) ok = false
    }
    if (!ok) {
      throw new HttpTransportError(res.status, 'invalid session id')
    }
    this.sessionId = raw
  }

  /* ---------------- the SSE response stream ---------------- */

  private async readSseStream(
    res: Response,
    msg: JsonRpcMessage,
    id: number,
    controller: AbortController,
  ): Promise<void> {
    let current = res
    let resumes = 0
    let retryMs = SSE_RESUME_DEFAULT_RETRY_MS
    for (;;) {
      const sse = new SseReader()
      const result = await this.pumpSse(current, controller, sse, (ev) => this.dispatchSseEvent(ev, msg, id))
      // review 27 (F1): the reader records retry: on every event, the priming
      // one included (it is never dispatched)
      const lastRetry = sse.retryMs()
      if (lastRetry !== null) retryMs = Math.min(lastRetry, SSE_RESUME_MAX_RETRY_MS)
      if (result === 'answered' || controller.signal.aborted) return
      // the stream closed before the response
      const seenId = sse.lastEventId()
      if (this.mode !== 'legacy' || seenId === undefined || resumes >= SSE_RESUME_MAX) {
        // §4.6: no id seen, the cap, or a modern era (no resume at all)
        throw new Error('stream closed before the response')
      }
      resumes += 1
      // §4.6: wait the last retry: value (default 1000 ms, capped at 10 s)
      await this.sleepAbortable(Math.min(retryMs, SSE_RESUME_MAX_RETRY_MS), controller.signal)
      // §4.6: GET the URL with Accept: text/event-stream, Last-Event-ID, the
      // session id and the protocol version
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
        'Last-Event-ID': seenId,
      }
      this.applyLegacyHeaders(headers)
      this.applyConfiguredHeaders(headers)
      let res2: Response
      try {
        res2 = await fetch(this.opts.url, { method: 'GET', headers, redirect: 'error', signal: controller.signal })
      } catch (err) {
        if (isAbortError(err)) return
        throw new HttpTransportError(null, `the resume GET failed: ${errMessage(err)}`)
      }
      if (res2.status === 405) {
        // §4.6: a 405 -> "stream closed before the response"
        throw new Error('stream closed before the response')
      }
      if (res2.status < 200 || res2.status >= 300) {
        const text = await this.readBodyCapped(res2, controller)
        const rpcErr = parseJsonRpcError(text)
        if (rpcErr !== null) this.conn.handleMessage({ jsonrpc: '2.0', id, error: rpcErr })
        else throw new HttpTransportError(res2.status, `the resume GET answered with HTTP ${res2.status}`)
        return
      }
      const ct2 = (res2.headers.get('content-type') ?? '').toLowerCase()
      if (ct2.includes('text/event-stream')) {
        current = res2
        continue // keep resuming from the new stream
      }
      const text2 = await this.readBodyCapped(res2, controller)
      let parsed2: unknown
      try {
        parsed2 = JSON.parse(text2)
      } catch {
        throw new HttpTransportError(res2.status, 'the resume GET answered with a non-JSON body')
      }
      this.deliverJsonAnswer(parsed2, msg, id, res2.status)
      return
    }
  }

  private async pumpSse(
    res: Response,
    controller: AbortController,
    sse: SseReader,
    /** true when the event answered the request: the stream is done (review
        27 F1: an answered stream is never resumed) */
    onEvent: (ev: SseEvent) => boolean,
  ): Promise<'ended' | 'answered'> {
    const body = res.body
    if (!body) return 'ended'
    const decoder = new StringDecoder('utf8')
    const reader = body.getReader()
    // §4.6: cancelling aborts the POST (closing the response stream); release the
    // body reader as soon as the signal fires so the connection is not left held
    const onAbort = (): void => { void reader.cancel().catch(() => undefined) }
    controller.signal.addEventListener('abort', onAbort, { once: true })
    try {
      for (;;) {
        if (controller.signal.aborted) {
          await reader.cancel().catch(() => undefined)
          return 'ended'
        }
        const { done, value } = await reader.read()
        if (done) break
        const events = sse.feed(decoder.write(value))
        for (const ev of events) {
          // §4.6: one SSE event over 4 MB is aborted
          if (Buffer.byteLength(ev.data, 'utf8') > HTTP_MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => undefined)
            controller.abort()
            throw new HttpTransportError(res.status, 'the MCP server SSE event is over 4 MB')
          }
          if (onEvent(ev)) {
            await reader.cancel().catch(() => undefined)
            return 'answered'
          }
        }
        // the guard: an unterminated event - or an unterminated line, review
        // 27 F3 - must not grow the buffer without bound (the exact 4 MB cap
        // is the per-event check above)
        if (sse.bufferedChars() > HTTP_MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => undefined)
          controller.abort()
          throw new HttpTransportError(res.status, 'the MCP server SSE event is over 4 MB')
        }
      }
      // end of stream: flush a trailing partial event (lenient EOF)
      for (const ev of sse.finish()) {
        if (Buffer.byteLength(ev.data, 'utf8') > HTTP_MAX_RESPONSE_BYTES) {
          controller.abort()
          throw new HttpTransportError(res.status, 'the MCP server SSE event is over 4 MB')
        }
        if (onEvent(ev)) return 'answered'
      }
      return 'ended'
    } catch (err) {
      // our own cap error (thrown after controller.abort()) must propagate; only
      // an external abort (or an abort-shaped stream error) ends the stream cleanly
      if (err instanceof HttpTransportError) throw err
      if (isAbortError(err) || controller.signal.aborted) return 'ended'
      throw err
    } finally {
      controller.signal.removeEventListener('abort', onAbort)
      reader.releaseLock()
    }
  }

  /** Feeds one SSE event. Returns true when it answered our request. */
  private dispatchSseEvent(ev: SseEvent, msg: JsonRpcMessage, id: number): boolean {
    let parsed: unknown
    try {
      parsed = JSON.parse(ev.data)
    } catch {
      // §4.6: non-JSON data is dropped and logged. The log names the size
      // only: the data could echo the session id, which is never logged.
      this.log(`[sse] dropping non-JSON SSE data (${ev.data.length} chars)`)
      return false
    }
    if (!isJsonRpcMessage(parsed)) {
      this.log(`[sse] dropping non-JSON-RPC SSE data (${ev.data.length} chars)`)
      return false
    }
    const m = parsed as JsonRpcMessage
    // the response for our request
    if (typeof m.method !== 'string' && m.id === id && (m.result !== undefined || m.error !== undefined)) {
      this.conn.handleMessage(m)
      return true
    }
    if (typeof m.method !== 'string') return false // a response for another id
    if (this.mode !== 'legacy') {
      // §4.6 (modern): SSE notifications before the response (progress,
      // message) are only logged; a modern server sends no requests on the
      // stream, so purr never answers one
      this.log(`[sse] ${m.method} ignored (only the legacy era reads the stream)`)
      return false
    }
    // legacy: the session decides (ping -> {}, anything else -> -32601;
    // notifications/tools/list_changed re-lists)
    this.conn.handleMessage(m)
    return false
  }

  /* ---------------- the headers (§4.6) ---------------- */

  private buildHeaders(msg: JsonRpcMessage): Record<string, string> {
    const h: Record<string, string> = {}
    h['Content-Type'] = 'application/json'
    h['Accept'] = 'application/json, text/event-stream'
    this.applyRequestProtocolHeaders(h, msg)
    this.applyConfiguredHeaders(h)
    return h
  }

  private applyRequestProtocolHeaders(h: Record<string, string>, msg: JsonRpcMessage): void {
    switch (this.mode) {
      case 'probe':
      case 'modern': {
        // §4.6: MCP-Protocol-Version equal to the body's _meta protocolVersion
        h['MCP-Protocol-Version'] = this.bodyProtocolVersion(msg) ?? MODERN_PROTOCOL_VERSION
        if (typeof msg.method === 'string') h['Mcp-Method'] = msg.method
        if (this.mode === 'modern' && msg.method === 'tools/call') {
          const params = msg.params as Record<string, unknown> | undefined
          const name = params?.['name']
          if (typeof name === 'string') {
            // §4.6: Mcp-Name with the Base64 sentinel rule
            h['Mcp-Name'] = encodeMcpHeaderValue(name)
            // §4.6: Mcp-Param-* from the tool's x-mcp-header markings
            for (const marking of this.markingsFor(name)) {
              const arg = resolveArgPath(
                params?.['arguments'] as Record<string, unknown> | undefined,
                marking.path,
              )
              const formatted = formatMcpParamValue(arg)
              if (formatted !== null) h[`Mcp-Param-${marking.header}`] = formatted
            }
          }
        }
        break
      }
      case 'legacy-initialize':
        // §4.6: no _meta, no Mcp-Method / Mcp-Name, no MCP-Protocol-Version
        // header on the initialize request
        break
      case 'legacy':
        this.applyLegacyHeaders(h)
        break
    }
  }

  /** §4.6 (legacy): the session id and the negotiated version go on every
      later HTTP request (POST, GET, DELETE). */
  private applyLegacyHeaders(h: Record<string, string>): void {
    if (this.legacyVersion !== null) h['MCP-Protocol-Version'] = this.legacyVersion
    if (this.sessionId !== null) h['Mcp-Session-Id'] = this.sessionId
  }

  private bodyProtocolVersion(msg: JsonRpcMessage): string | null {
    const params = msg.params as Record<string, unknown> | undefined
    const meta = params?.['_meta']
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return null
    const v = (meta as Record<string, unknown>)[META_PROTOCOL_VERSION]
    return typeof v === 'string' ? v : null
  }

  private markingsFor(toolName: string): { header: string; path: string[] }[] {
    const tool = this.tools.find((t) => t.name === toolName)
    if (!tool) return []
    const check = checkXHeaders(tool.inputSchema)
    return check.ok ? check.markings : []
  }

  /** §4.6: configured headers go on every request, except names colliding
      case-insensitively with a protocol header (ignored, a log line names
      the key) or values with CR, LF or another control character (dropped, a
      log line names the key). Values never appear in logs, errors or the
      audit; each problem is logged once per key, never per request. */
  private applyConfiguredHeaders(h: Record<string, string>): void {
    for (const [key, value] of Object.entries(this.opts.headers ?? {})) {
      const lower = key.toLowerCase()
      if (isProtocolHeaderName(lower)) {
        if (!this.loggedHeaderKeys.has(lower)) {
          this.loggedHeaderKeys.add(lower)
          this.log(`[headers] ignoring configured header ${key} (it collides with a protocol header)`)
        }
        continue
      }
      if (hasControlChar(value)) {
        if (!this.loggedHeaderKeys.has(lower)) {
          this.loggedHeaderKeys.add(lower)
          this.log(`[headers] dropping configured header ${key} (control character in the value)`)
        }
        continue
      }
      h[key] = value
    }
  }

  /* ---------------- cancel and helpers ---------------- */

  private cancelInFlight(id: number, reason: string): void {
    const controller = this.inFlight.get(id)
    if (!controller) return
    if (this.mode === 'legacy') {
      // §4.6 (legacy): disconnection is NOT cancellation: POST
      // notifications/cancelled, then abort the stream
      this.conn.notify('notifications/cancelled', { requestId: id, reason })
    }
    // §4.6 (modern and probe): cancelling = aborting the POST (closing the
    // response stream); no notifications/cancelled on HTTP for modern
    controller.abort()
  }

  private async postNoIdMessage(msg: JsonRpcMessage, label: string): Promise<void> {
    const controller = new AbortController()
    this.extraControllers.add(controller)
    try {
      const res = await fetch(this.opts.url, {
        method: 'POST',
        headers: this.buildHeaders(msg),
        body: JSON.stringify(msg),
        redirect: 'error',
        signal: controller.signal,
      })
      await drainBody(res)
      if (res.status < 200 || res.status >= 300) {
        // §4.6: a notification (or, legacy only, a response) is answered 202
        throw new HttpTransportError(res.status, `the server answered the ${label} with HTTP ${res.status}`)
      }
    } catch (err) {
      if (isAbortError(err)) return
      this.log(`[http] the ${label} failed: ${errMessage(err)}`)
    } finally {
      this.extraControllers.delete(controller)
    }
  }

  private async readBodyCapped(res: Response, controller: AbortController): Promise<string> {
    const body = res.body
    if (!body) return ''
    const decoder = new StringDecoder('utf8')
    const reader = body.getReader()
    let text = ''
    let bytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (controller.signal.aborted) {
          await reader.cancel().catch(() => undefined)
          throw abortError()
        }
        bytes += value.byteLength
        if (bytes > HTTP_MAX_RESPONSE_BYTES) {
          // §4.6: a response over 4 MB is aborted
          await reader.cancel().catch(() => undefined)
          controller.abort()
          throw new HttpTransportError(res.status, 'the MCP server response is over 4 MB')
        }
        text += decoder.write(value)
      }
      text += decoder.end()
      return text
    } finally {
      reader.releaseLock()
    }
  }

  private async sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const finish = (err?: Error): void => {
        signal.removeEventListener('abort', onAbort)
        if (err) reject(err)
        else resolve()
      }
      const onAbort = (): void => finish(abortError())
      if (signal.aborted) {
        onAbort()
        return
      }
      const timer = setTimeout(() => finish(), ms)
      timer.unref?.()
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private log(line: string): void {
    this.lines.push(line)
    while (this.lines.length > STDERR_LOG_MAX_LINES) this.lines.shift()
  }
}