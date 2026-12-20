/* ============================================================
    Row 26 (§4.2, §4.5) + row 27 (§4.6): one MCP server session.
    Version negotiation is built EXACTLY from §4.5 (verified
    2026-12-15 against modelcontextprotocol.io), not from memory:
    - the modern probe is the first message, with the exact
      _meta keys; a DiscoverResult or -32022 means modern
      (-32022 retries with a supported version purr knows,
      else "not running", never a legacy fallback); any other
      error or a 10 s timeout means legacy;
    - the legacy handshake is the exact initialize request, the
      accepted versions are 2025-11-25 / 2025-06-18 / 2025-03-26 /
      2024-11-05, anything else shuts the server down with
      `unsupported protocol version <v>` in the log; then
      notifications/initialized (no params) and only then
      tools/list; legacy requests carry no _meta;
    - a legacy server may send requests: ping is answered with
      {"result":{}}, any other request with -32601; a modern
      server sends no requests and purr never answers it;
    - notifications/tools/list_changed re-lists only a legacy
      session whose capabilities.tools.listChanged is true;
      a modern session lists its tools when it starts.
    The era is cached for the life of the process.
    Row 27 (§4.6): the negotiation runs on a SessionTransport -
    the stdio line wiring (behaviour unchanged) or the Streamable
    HTTP transport (http.ts). The HTTP transport classifies probe
    failures by status (§4.6 era detection); everything else here
    is shared. The era is cached per server config while purr
    runs (one session per config, kept while it lives).
    ============================================================ */
import { isValidMcpToolName } from '../../../../../shared/mcp'
import { JsonRpcConnection, JsonRpcTimeoutError, McpError, type ServerRequest } from './jsonrpc'
import { HttpMcpTransport, HttpTransportError } from './http'
import { spawnServer, type ShutdownTimings, type StdioServer } from './stdio'
import type { SessionTransport } from './transport'
import {
  ACCEPTED_LEGACY_VERSIONS,
  LEGACY_REQUEST_VERSION,
  MAX_LIST_PAGES,
  META_SERVER_INFO,
  MCP_CALL_TIMEOUT_MS,
  MODERN_PROTOCOL_VERSION,
  PROBE_TIMEOUT_MS,
  PURR_KNOWN_MODERN_VERSIONS,
  STDERR_LOG_MAX_LINES,
  UNSUPPORTED_PROTOCOL_VERSION_CODE,
  modernMeta,
  type McpTool,
} from './types'

export type McpEra = 'modern' | 'legacy'

export interface SessionOptions {
  /** the server config name; every tool of the session carries it */
  serverName: string
  /** stdio: the executable to spawn (shell is never involved). Required
      unless `http` is set (row 27). */
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** row 27 (§4.6): the Streamable HTTP endpoint; when present the session
      talks HTTP instead of spawning a process */
  http?: { url: string; headers?: Record<string, string> }
  clientInfo: { name: string; version: string }
  /** defaults: PROBE_TIMEOUT_MS (10 s), MCP_CALL_TIMEOUT_MS (60 s), the
      spec shutdown timings; the unit tests inject smaller values */
  probeTimeoutMs?: number
  callTimeoutMs?: number
  shutdownTimings?: ShutdownTimings
  onToolsChanged?: (tools: McpTool[]) => void
  /** cancels a start in flight (the server was removed or disabled, or purr
      quits): the pending request rejects at once and the spawned process
      gets the spec shutdown before startSession rejects */
  signal?: AbortSignal
}

export interface StartResult {
  era: McpEra
  serverInfo: { name?: string; version?: string } | null
  instructions: string | null
  capabilities: Record<string, unknown>
  tools: McpTool[]
}

export interface McpSession {
  era(): McpEra | null
  connected(): boolean
  /** true once the server process exited (X12 asserts the kill); http has
      no process, so always false */
  exited(): boolean
  pid(): number | null
  currentTools(): McpTool[]
  serverInfo(): { name?: string; version?: string } | null
  instructions(): string | null
  /** the merged log: transport lines (stdio: stderr, dropped stdout; http:
      the transport log) + session lines */
  logLines(): string[]
  listTools(): Promise<McpTool[]>
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  /** the spec shutdown; `timings` overrides for the quit path (close stdin
      and SIGTERM at once, no waiting) */
  shutdown(timings?: ShutdownTimings): Promise<void>
}

/** Recognizes a DiscoverResult (§4.5): {resultType, supportedVersions[],
    capabilities, _meta{serverInfo}, instructions?}. The resultType VALUE is
    not pinned by §4.5, so recognition is structural: an object with a
    supportedVersions array, or with a resultType field. */
function isDiscoverResult(v: unknown): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  if (Array.isArray(r['supportedVersions'])) return true
  return typeof r['resultType'] === 'string'
}

function supportedVersionsOf(err: McpError): string[] {
  const data = err.data
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const supported = (data as Record<string, unknown>)['supported']
    if (Array.isArray(supported)) return supported.filter((s): s is string => typeof s === 'string')
  }
  return []
}

/** The stdio SessionTransport (row 26 behaviour, unchanged): spawns the
    server, wires stdout into the JSON-RPC connection and a process exit
    into closeAll. */
function createStdioTransport(
  opts: SessionOptions,
  serverName: string,
  callTimeoutMs: number,
  shutdownTimings: ShutdownTimings | undefined,
  handlers: {
    onRequest: (req: ServerRequest) => void
    onNotification: (method: string, params?: Record<string, unknown>) => void
  },
): SessionTransport {
  const stdio: StdioServer = spawnServer(opts.command ?? '', opts.args ?? [], opts.env ?? {})
  const conn = new JsonRpcConnection(
    { send: (line) => stdio.write(line) },
    {
      callTimeoutMs,
      onRequest: handlers.onRequest,
      onNotification: handlers.onNotification,
    },
  )
  stdio.onMessage((msg) => conn.handleMessage(msg))
  stdio.onExit(() => {
    // the server died: every pending request rejects, later calls report
    // "not running" through connected() === false
    conn.closeAll(new Error(`MCP server ${serverName} exited`))
  })
  return {
    request: (method, params, o) => conn.request(method, params, o),
    notify: (method, params) => conn.notify(method, params),
    // §4.5 (stdio): notifications are fire-and-forget; nothing to await
    notifyChecked: async (method, params) => {
      conn.notify(method, params)
    },
    beginLegacyInitialize: () => undefined,
    setLegacyVersion: () => undefined,
    setModern: () => undefined,
    setTools: () => undefined,
    // §4.6 x-mcp-header is an http/modern feature; stdio keeps every tool
    dropInvalidXHeaderTools: (list) => list,
    // §4.5 (stdio): the probe classification is the shared rule alone
    probeVerdict: () => undefined,
    alive: () => !stdio.hasExited(),
    exited: () => stdio.hasExited(),
    pid: () => stdio.pid(),
    logLines: () => stdio.logLines(),
    abortAll: () => undefined,
    closeAllPending: (err) => conn.closeAll(err),
    shutdown: (timings) => stdio.shutdown(timings ?? shutdownTimings),
  }
}

export async function startSession(opts: SessionOptions): Promise<{ session: McpSession; result: StartResult }> {
  const serverName = opts.serverName
  const callTimeoutMs = opts.callTimeoutMs ?? MCP_CALL_TIMEOUT_MS
  const probeTimeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS
  const shutdownTimings = opts.shutdownTimings

  const sessionLines: string[] = []
  const pushSessionLine = (line: string): void => {
    sessionLines.push(line)
    while (sessionLines.length > STDERR_LOG_MAX_LINES) sessionLines.shift()
  }

  let era: McpEra | null = null
  let modernVersion = MODERN_PROTOCOL_VERSION
  let capabilities: Record<string, unknown> = {}
  let serverInfo: { name?: string; version?: string } | null = null
  let instructions: string | null = null
  let tools: McpTool[] = []

  // row 27 (§4.6): the negotiation runs on the stdio line wiring or on the
  // Streamable HTTP transport; the handlers below are shared
  const transport: SessionTransport = opts.http
    ? new HttpMcpTransport({
        url: opts.http.url,
        headers: opts.http.headers,
        serverName,
        callTimeoutMs,
        rehandshake: () => runLegacyHandshake(),
        relistTools: () => listTools(),
        onServerRequest: (req) => handleServerRequest(req),
        onServerNotification: (method, params) => {
          void handleNotification(method, params)
        },
      })
    : createStdioTransport(opts, serverName, callTimeoutMs, shutdownTimings, {
        onRequest: (req) => handleServerRequest(req),
        onNotification: (method, params) => {
          void handleNotification(method, params)
        },
      })

  const meta = (): Record<string, unknown> => modernMeta(opts.clientInfo, modernVersion)
  const alive = (): boolean => transport.alive()
  // review 26 (F2): a cancelled start must not leave its process behind
  let aborted = false
  const onAbort = (): void => {
    aborted = true
    transport.closeAllPending(new Error(`MCP server ${serverName} start cancelled`))
  }

  function handleServerRequest(req: ServerRequest): void {
    if (era === 'modern') {
      // §4.5: a modern server sends no requests; purr never writes responses
      pushSessionLine(`[server] request ${req.method} ignored (modern era sends no requests)`)
      return
    }
    if (req.method === 'ping') {
      // §4.5: purr answers ping with {"result":{}}
      req.respond({})
      return
    }
    req.respondError(-32601, 'Method not found')
  }

  async function handleNotification(method: string, _params?: Record<string, unknown>): Promise<void> {
    if (method !== 'notifications/tools/list_changed') return
    // §4.5: re-list ONLY a legacy session whose capabilities.tools.listChanged
    // is true; modern servers deliver notifications only on subscriptions/listen
    if (era !== 'legacy') return
    const toolsCap = capabilities['tools']
    const listChanged = toolsCap !== null && typeof toolsCap === 'object'
      && (toolsCap as Record<string, unknown>)['listChanged'] === true
    if (!listChanged) return
    try {
      tools = await listTools()
      opts.onToolsChanged?.(tools)
    } catch {
      // a failed re-list leaves the previous tool list in place
    }
  }

  async function listTools(): Promise<McpTool[]> {
    const out: McpTool[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      if (!alive()) throw new Error(`MCP server ${serverName} is not running`)
      const params: Record<string, unknown> = {}
      // §4.5: every later modern request carries the same three _meta keys;
      // legacy requests carry none
      if (era === 'modern') params['_meta'] = meta()
      if (cursor !== undefined) params['cursor'] = cursor
      const result = await transport.request('tools/list', params, { timeoutMs: callTimeoutMs })
      const list = result !== null && typeof result === 'object' && Array.isArray((result as Record<string, unknown>)['tools'])
        ? (result as Record<string, unknown>)['tools'] as unknown[]
        : []
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const t = item as Record<string, unknown>
        // a name outside the MCP alphabet is dropped: it must not reach the
        // prompt line or the confirm box
        if (!isValidMcpToolName(t['name'])) continue
        const annotations = t['annotations']
        const readOnlyHint = annotations !== null && typeof annotations === 'object' && !Array.isArray(annotations)
          && (annotations as Record<string, unknown>)['readOnlyHint'] === true
        const inputSchema = t['inputSchema']
        out.push({
          server: serverName,
          name: t['name'],
          description: typeof t['description'] === 'string' ? t['description'] : '',
          inputSchema: inputSchema !== null && typeof inputSchema === 'object' && !Array.isArray(inputSchema)
            ? (inputSchema as Record<string, unknown>)
            : {},
          readOnlyHint,
        })
      }
      const nextCursor = result !== null && typeof result === 'object'
        ? (result as Record<string, unknown>)['nextCursor']
        : undefined
      if (typeof nextCursor !== 'string' || nextCursor === '') break
      cursor = nextCursor
    }
      // §4.6 (http, modern era): the transport drops from the list a tool
      // whose x-mcp-header is invalid (a log line names the tool) and uses
      // the kept markings for the Mcp-Param-* headers; the stdio transport
      // returns the list unchanged
      const pruned = transport.dropInvalidXHeaderTools(out)
      transport.setTools(pruned)
      return pruned
    }

  // review 26 (F1): every way out of the negotiation other than success
  // shuts the transport down, so a failed start never leaves an
  // orphan behind (tools/list failing after the handshake was one)
  async function negotiate(): Promise<void> {
    checkAborted()
    // ---- the modern probe: the first message on a new session (§4.5 stdio,
    // §4.6 http: the first POST with the modern headers)
    try {
      const res = await transport.request('server/discover', { _meta: meta() }, { timeoutMs: probeTimeoutMs })
      if (isDiscoverResult(res)) {
        era = 'modern'
        transport.setModern()
        const r = res as Record<string, unknown>
        const meta_ = r['_meta']
        if (meta_ !== null && typeof meta_ === 'object' && !Array.isArray(meta_)) {
          const info = (meta_ as Record<string, unknown>)[META_SERVER_INFO]
          if (info !== null && typeof info === 'object' && !Array.isArray(info)) {
            const i = info as Record<string, unknown>
            serverInfo = {
              ...(typeof i['name'] === 'string' ? { name: i['name'] } : {}),
              ...(typeof i['version'] === 'string' ? { version: i['version'] } : {}),
            }
          }
        }
        if (r['capabilities'] !== null && typeof r['capabilities'] === 'object' && !Array.isArray(r['capabilities'])) {
          capabilities = r['capabilities'] as Record<string, unknown>
        }
        instructions = typeof r['instructions'] === 'string' ? r['instructions'] : null
      }
      // a result that is not a DiscoverResult: fall through to legacy
    } catch (err) {
      if (err instanceof McpError && err.code === UNSUPPORTED_PROTOCOL_VERSION_CODE) {
        // §4.5: a recognized modern error -> modern; retry with a version from
        // data.supported that purr knows, else "not running"; DO NOT fall back
        era = 'modern'
        transport.setModern()
        const supported = supportedVersionsOf(err)
        const known = supported.find((v) => PURR_KNOWN_MODERN_VERSIONS.includes(v))
        if (!known) {
          const reason = supported.length > 0
            ? `unsupported protocol version: the server supports ${supported.join(', ')}, purr knows ${PURR_KNOWN_MODERN_VERSIONS.join(', ')}`
            : 'unsupported protocol version: the server answered -32022 without a supported version list'
          pushSessionLine(`[negotiation] ${reason}`)
          await transport.shutdown()
          throw new Error(`MCP server ${serverName} is not running (${reason})`)
        }
        modernVersion = known
        try {
          const retry = await transport.request('server/discover', { _meta: meta() }, { timeoutMs: probeTimeoutMs })
          if (isDiscoverResult(retry)) {
            const r = retry as Record<string, unknown>
            if (r['capabilities'] !== null && typeof r['capabilities'] === 'object' && !Array.isArray(r['capabilities'])) {
              capabilities = r['capabilities'] as Record<string, unknown>
            }
            instructions = typeof r['instructions'] === 'string' ? r['instructions'] : null
            const meta_ = r['_meta']
            if (meta_ !== null && typeof meta_ === 'object' && !Array.isArray(meta_)) {
              const info = (meta_ as Record<string, unknown>)[META_SERVER_INFO]
              if (info !== null && typeof info === 'object' && !Array.isArray(info)) {
                const i = info as Record<string, unknown>
                serverInfo = {
                  ...(typeof i['name'] === 'string' ? { name: i['name'] } : {}),
                  ...(typeof i['version'] === 'string' ? { version: i['version'] } : {}),
                }
              }
            }
          } else {
            throw new Error(`the server answered the retry with a non-DiscoverResult for ${known}`)
          }
        } catch (retryErr) {
          const reason = retryErr instanceof Error ? retryErr.message : String(retryErr)
          pushSessionLine(`[negotiation] unsupported protocol version retry failed: ${reason}`)
          await transport.shutdown()
          throw new Error(`MCP server ${serverName} is not running (${reason})`)
        }
      } else {
        // row 27 (§4.6): the HTTP transport classifies the probe failure by
        // status; 'fatal' means the server is not running (5xx, network,
        // -32020/-32021), with NO legacy fallback. stdio returns undefined
        // and keeps the §4.5 rule: any other error or timeout -> legacy.
        const verdict = transport.probeVerdict(err)
        if (verdict === 'fatal') {
          const reason = err instanceof Error ? err.message : String(err)
          pushSessionLine(`[negotiation] ${reason}`)
          await transport.shutdown()
          throw new Error(`MCP server ${serverName} is not running (${reason})`)
        }
        // JsonRpcTimeoutError (the 10 s decision), a 4xx with an empty /
        // non-JSON-RPC body or any other code, or a stdio error: legacy, fall
        // back to initialize (§4.5; the fallback is NOT keyed to one code)
      }
    }

    checkAborted()
    // ---- the legacy handshake (§4.5, 2025-11-25 lifecycle; §4.6 http adds
    // the session id capture and the 202 for notifications/initialized)
    if (era === null) {
      era = 'legacy'
      if (!alive()) {
        throw new Error(`MCP server ${serverName} is not running`)
      }
      await runLegacyHandshake()
    }

    checkAborted()
    if (!alive()) {
      throw new Error(`MCP server ${serverName} is not running`)
    }
    tools = await listTools()
    checkAborted()
  }

  /** The legacy handshake, shared by the start and by the §4.6 re-handshake
      a 404 triggers: initialize (no protocol headers on http), the version
      check, then notifications/initialized (http: expects 202). Throws on
      every failure; the start's outer catch shuts the transport down. */
  async function runLegacyHandshake(): Promise<void> {
    transport.beginLegacyInitialize()
    let initResult: unknown
    try {
      initResult = await transport.request('initialize', {
        protocolVersion: LEGACY_REQUEST_VERSION,
        capabilities: {},
        clientInfo: { name: opts.clientInfo.name, version: opts.clientInfo.version },
      }, { timeoutMs: callTimeoutMs })
    } catch (err) {
      // §4.6: the deprecated HTTP+SSE transport (2024-11-05, GET + endpoint
      // event) is not supported: if initialize also fails with 400/404/405
      // the server is "not running" with that exact message. A JSON-RPC error
      // body (an init error such as -32602) keeps the §4.5 formatting.
      if (err instanceof HttpTransportError && err.status !== null
        && (err.status === 400 || err.status === 404 || err.status === 405)) {
        const reason = 'legacy HTTP+SSE transport (2024-11-05) is not supported'
        pushSessionLine(`[negotiation] ${reason}`)
        throw new Error(`MCP server ${serverName} is not running (${reason})`)
      }
      // an init error such as -32602 Unsupported protocol version is shown
      // the same way: the reason goes in the log and the server is shut down
      const reason = err instanceof McpError ? `initialize error ${err.code}: ${err.message}`
        : err instanceof Error ? err.message : String(err)
      pushSessionLine(`[negotiation] ${reason}`)
      throw new Error(`MCP server ${serverName} is not running (${reason})`)
    }
    const r = initResult !== null && typeof initResult === 'object' && !Array.isArray(initResult)
      ? initResult as Record<string, unknown>
      : null
    const pv = r && typeof r['protocolVersion'] === 'string' ? r['protocolVersion'] : ''
    if (!r || !ACCEPTED_LEGACY_VERSIONS.includes(pv)) {
      // the spec: the client SHOULD disconnect; the log shows the reason
      pushSessionLine(`unsupported protocol version ${pv || '(none)'}`)
      throw new Error(`MCP server ${serverName} is not running (unsupported protocol version ${pv || '(none)'})`)
    }
    if (r['capabilities'] !== null && typeof r['capabilities'] === 'object' && !Array.isArray(r['capabilities'])) {
      capabilities = r['capabilities'] as Record<string, unknown>
    }
    const si = r['serverInfo']
    if (si !== null && typeof si === 'object' && !Array.isArray(si)) {
      const i = si as Record<string, unknown>
      serverInfo = {
        ...(typeof i['name'] === 'string' ? { name: i['name'] } : {}),
        ...(typeof i['version'] === 'string' ? { version: i['version'] } : {}),
      }
    }
    instructions = typeof r['instructions'] === 'string' ? r['instructions'] : null
    // §4.6 (http): from here every request carries the negotiated version and
    // the captured session id; the stdio transport ignores both
    transport.setLegacyVersion(pv)
    // the notification, no params, and only then tools/list (§4.5; §4.6: on
    // http it is POSTed and expects 202)
    await transport.notifyChecked('notifications/initialized')
  }

  const checkAborted = (): void => {
    if (aborted) throw new Error(`MCP server ${serverName} start cancelled`)
  }
  if (opts.signal?.aborted) onAbort()
  else opts.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    await negotiate()
  } catch (err) {
    await transport.shutdown()
    throw err
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
  }

  const session: McpSession = {
    era: () => era,
    connected: () => era !== null && alive(),
    exited: () => transport.exited(),
    pid: () => transport.pid(),
    currentTools: () => tools,
    serverInfo: () => serverInfo,
    instructions: () => instructions,
    logLines: () => [...transport.logLines(), ...sessionLines],
    listTools: async () => {
      tools = await listTools()
      return tools
    },
    callTool: async (name, args, signal) => {
      if (!era || !alive()) throw new Error(`MCP server ${serverName} is not running`)
      const params: Record<string, unknown> = { name, arguments: args }
      if (era === 'modern') params['_meta'] = meta()
      return transport.request('tools/call', params, { timeoutMs: callTimeoutMs, signal })
    },
    shutdown: async (timings) => {
      transport.closeAllPending(new Error(`MCP server ${serverName} shut down`))
      await transport.shutdown(timings)
    },
  }

  // negotiate() always sets the era before it returns
  const finalEra: McpEra = era ?? 'legacy'
  return { session, result: { era: finalEra, serverInfo, instructions, capabilities, tools } }
}