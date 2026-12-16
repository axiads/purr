/* ============================================================
   Row 26 (§4.2): the JSON-RPC 2.0 layer of one MCP connection -
   ids, the pending map, the 60 s per-call timeouts and
   notifications/cancelled. Pure module: no electron imports.
   ============================================================ */
import { MCP_CALL_TIMEOUT_MS, type JsonRpcMessage } from './types'

/** A JSON-RPC error answer from the server; `data` carries e.g. the
    UnsupportedProtocolVersionError payload ({ supported[], requested }). */
export class McpError extends Error {
  readonly code: number
  readonly data: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'McpError'
    this.code = code
    this.data = data
  }
}

/** A request that got no answer within its timeout. The session tells the
    two apart by instanceof: a probe timeout means legacy, a call timeout
    is an error observation. */
export class JsonRpcTimeoutError extends Error {
  readonly method: string
  readonly timeoutMs: number
  constructor(method: string, timeoutMs: number) {
    super(`${method} timed out after ${timeoutMs}ms`)
    this.name = 'JsonRpcTimeoutError'
    this.method = method
    this.timeoutMs = timeoutMs
  }
}

export interface JsonRpcTransport {
  /** writes one newline-terminated JSON-RPC line to the server */
  send(line: string): void
}

/** One request the server sent to purr (a legacy server may ping; §4.5). */
export interface ServerRequest {
  method: string
  params?: Record<string, unknown>
  respond(result: unknown): void
  respondError(code: number, message: string, data?: unknown): void
}

export interface JsonRpcOptions {
  callTimeoutMs?: number
  onRequest?: (req: ServerRequest) => void
  onNotification?: (method: string, params?: Record<string, unknown>) => void
  /** row 27 (§4.6): replaces the default notifications/cancelled when a
      pending request is cancelled. The HTTP transport sets it: modern
      cancel = abort the POST only, legacy = POST notifications/cancelled
      then abort. stdio leaves it unset and keeps the default. */
  onCancel?: (id: number, reason: string) => void
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
  timer: ReturnType<typeof setTimeout> | null
  method: string
}

export class JsonRpcConnection {
  private nextIdNum = 0
  private readonly pending = new Map<number, Pending>()
  private readonly transport: JsonRpcTransport
  private readonly opts: JsonRpcOptions

  constructor(transport: JsonRpcTransport, opts: JsonRpcOptions = {}) {
    this.transport = transport
    this.opts = opts
  }

  /** The next request id; ids are plain increasing integers from 1. */
  nextId(): number {
    this.nextIdNum += 1
    return this.nextIdNum
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    o: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const id = this.nextId()
    const timeoutMs = o.timeoutMs ?? this.opts.callTimeoutMs ?? MCP_CALL_TIMEOUT_MS
    return new Promise<unknown>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            // §4.2: a timed-out call is cancelled on the wire too
            this.cancelPending(id, 'timeout')
            reject(new JsonRpcTimeoutError(method, timeoutMs))
          }, timeoutMs)
        : null
      // the timer never holds a short-lived test process open
      timer?.unref?.()
      this.pending.set(id, { resolve, reject, timer, method })
      if (o.signal) {
        if (o.signal.aborted) {
          this.cancelPending(id, 'aborted')
          reject(new Error(`${method} was cancelled`))
          return
        }
        o.signal.addEventListener('abort', () => {
          if (this.pending.has(id)) {
            this.cancelPending(id, 'aborted')
            reject(new Error(`${method} was cancelled`))
          }
        }, { once: true })
      }
      const msg: JsonRpcMessage = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }
      this.transport.send(JSON.stringify(msg))
    })
  }

  /** A fire-and-forget notification (notifications/initialized, ...). */
  notify(method: string, params?: Record<string, unknown>): void {
    const msg: JsonRpcMessage = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
    this.transport.send(JSON.stringify(msg))
  }

  /** Removes a pending entry and tells the server (notifications/cancelled,
      or the transport's onCancel hook when it sets one: row 27 §4.6). */
  cancelPending(id: number, reason: string): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    if (entry.timer) clearTimeout(entry.timer)
    if (this.opts.onCancel) {
      this.opts.onCancel(id, reason)
      return
    }
    this.notify('notifications/cancelled', { requestId: id, reason })
  }

  /** row 27 (§4.6): rejects one pending request with a transport-level
      error that is not a JSON-RPC answer (a network failure, an unusable
      HTTP status). stdio never calls it; the HTTP transport does. */
  failRequest(id: number, err: Error): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    if (entry.timer) clearTimeout(entry.timer)
    entry.reject(err)
  }

  /** One parsed message from the server's stdout. */
  handleMessage(msg: JsonRpcMessage): void {
    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      // a server-to-client request (§4.5): the session decides the answer
      const id = msg.id
      const respond = (result: unknown): void => {
        this.transport.send(JSON.stringify({ jsonrpc: '2.0', id, result }))
      }
      const respondError = (code: number, message: string, data?: unknown): void => {
        this.transport.send(JSON.stringify({
          jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) },
        }))
      }
      this.opts.onRequest?.({ method: msg.method, params: msg.params, respond, respondError })
      return
    }
    if (typeof msg.method === 'string') {
      this.opts.onNotification?.(msg.method, msg.params)
      return
    }
    if (msg.id !== undefined && msg.id !== null && typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (entry.timer) clearTimeout(entry.timer)
      if (msg.error && typeof msg.error === 'object') {
        const code = typeof msg.error.code === 'number' ? msg.error.code : -1
        const message = typeof msg.error.message === 'string' ? msg.error.message : 'JSON-RPC error'
        entry.reject(new McpError(code, message, msg.error.data))
      } else {
        entry.resolve(msg.result)
      }
    }
  }

  /** Rejects every pending request (the server died or purr shut it down). */
  closeAll(err: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
  }
}