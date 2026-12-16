#!/usr/bin/env node
/* Row 28 (V47, extensions design §4.6 and §7.2): a FAKE MCP server speaking
   the MODERN era over Streamable HTTP with JSON answers, as a standalone
   Node script for the runtime check. Listens on 127.0.0.1 port 0 (an
   ephemeral port: npm run test:runtime owns the fixed ones) and reports
   the actual port on stdout as "PURR_FAKE_READY mcp-http <port>", the
   contract every fake of the suite follows (row 39). Never a real
   third-party server or URL.

   The client contract is src/main/domains/extensions/internal/mcp/http.ts (built from §4.6):
   - every client message is its own POST to /mcp, answered with one
     application/json object; a notification (no id) is answered 202 with
     no body;
   - the first POST is the modern server/discover probe; the fake answers
     it with a DiscoverResult, so the client stays in the modern era;
   - STRICT about the modern _meta like scripts/fake-mcp-modern.mjs (the
     stdio fake): a request after discover without the three _meta keys
     (io.modelcontextprotocol/protocolVersion, .../clientInfo,
     .../clientCapabilities) gets a -32601 'missing _meta' error, so a
     client that omits them cannot list tools (the runtime check asserts
     tools were found => _meta was sent);
   - tools/list: echo + fail; tools/call: echo -> text 'echo: <text>',
     fail -> isError result;
   - GET and DELETE on /mcp answer 405 (the modern era never uses them;
     the client ignores a 405 on DELETE and opens no GET stream);
   - every request (method, url, headers, body, json) is recorded and the
     log is served at GET /requests, so the runtime check can assert the
     §4.6 headers (Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name).
   - row 59: with FAKE_MCP_REQUIRE_HEADER=<name>:<value> in the fake's own
     environment (set by the test that spawns it, never sent through purr's
     renderer), every POST /mcp without that header value is answered 401,
     so a configured secret header is proven to reach the server. */
import { createServer } from 'node:http'

const META_V = 'io.modelcontextprotocol/protocolVersion'
const META_INFO = 'io.modelcontextprotocol/clientInfo'
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities'

const DISCOVER_RESULT = {
  resultType: 'discoverResult',
  supportedVersions: ['2026-07-28'],
  capabilities: { tools: { listChanged: false } },
  _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-http', version: '1.0.0' } },
  instructions: 'a fake http server for the purr runtime check',
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Echoes the text argument back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'fail',
    description: 'Always fails with isError.',
    inputSchema: { type: 'object', properties: {} },
  },
]

const rpcOk = (id, result) => ({ jsonrpc: '2.0', id, result })
const rpcErr = (id, code, message, data) => ({
  jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) },
})

const hasMeta = (params) => {
  const meta = params && typeof params === 'object' ? params._meta : undefined
  return !!meta && typeof meta === 'object'
    && typeof meta[META_V] === 'string'
    && meta[META_INFO] !== undefined
    && META_CAPS in meta
}

/** @type {{ method: string, url: string, headers: Record<string, string | string[] | undefined>, body: string, json: unknown }[]} */
const requests = []

const server = createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    let json = null
    try { json = JSON.parse(raw) } catch { /* not JSON */ }
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: raw, json })

    const sendJson = (obj, status = 200) => {
      const body = JSON.stringify(obj)
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
    }
    const accepted = () => { res.writeHead(202); res.end() }

    // the recording endpoint for the runtime check (never on /mcp)
    if (req.method === 'GET' && req.url === '/requests') {
      sendJson(requests)
      return
    }
    const need = process.env.FAKE_MCP_REQUIRE_HEADER ?? ''
    const cut = need.indexOf(':')
    if (cut > 0 && req.url === '/mcp' && req.headers[need.slice(0, cut).toLowerCase()] !== need.slice(cut + 1)) {
      sendJson(rpcErr(null, -32001, 'unauthorized'), 401)
      return
    }
    if (req.method !== 'POST' || req.url !== '/mcp') {
      // §4.6 (modern): no GET stream, no DELETE; a 405 is ignored by the client
      sendJson(rpcErr(null, -32601, 'Method not allowed'), 405)
      return
    }
    const m = json
    if (!m || typeof m !== 'object' || typeof m.method !== 'string') {
      sendJson(rpcErr(null, -32600, 'Invalid Request'), 400)
      return
    }
    const { id, method } = m
    const params = typeof m.params === 'object' && m.params !== null ? m.params : {}
    const isNotification = id === undefined || id === null

    if (method === 'server/discover') {
      // the modern probe: answered with the DiscoverResult, modern era
      sendJson(rpcOk(id, DISCOVER_RESULT))
      return
    }
    // every later modern request carries the same three _meta keys (§4.6);
    // the strict fake refuses the rest
    if (!hasMeta(params)) {
      if (isNotification) { accepted(); return }
      sendJson(rpcErr(id, -32601, 'missing _meta'))
      return
    }
    if (method === 'tools/list') {
      sendJson(rpcOk(id, { tools: TOOLS }))
      return
    }
    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : ''
      const args = typeof params.arguments === 'object' && params.arguments !== null ? params.arguments : {}
      if (name === 'echo') {
        sendJson(rpcOk(id, { content: [{ type: 'text', text: `echo: ${String(args.text ?? '')}` }] }))
      } else if (name === 'fail') {
        sendJson(rpcOk(id, { content: [{ type: 'text', text: 'fail tool exploded' }], isError: true }))
      } else {
        sendJson(rpcErr(id, -32601, `unknown tool: ${name}`))
      }
      return
    }
    if (method === 'ping') {
      if (isNotification) { accepted(); return }
      sendJson(rpcOk(id, {}))
      return
    }
    if (isNotification) { accepted(); return } // any other notification: 202
    sendJson(rpcErr(id, -32601, `Method not found: ${method}`))
  })
})

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address()
  console.log(`PURR_FAKE_READY mcp-http ${port}`)
})