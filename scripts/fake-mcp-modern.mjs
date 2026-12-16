#!/usr/bin/env node
/* Row 26 (extensions design §4.5, §7.1): a FAKE MCP server, modern era, as a
   Node script for the unit tests (X8, X9) and the runtime check (V41). Never
   a real third-party server. Line-delimited JSON-RPC on stdio.

   Behaviour:
   - answers server/discover with a DiscoverResult (the exact §4.5 shape);
     modes via argv[2]: 'unsupported-version' answers the FIRST discover with
     the recognized modern error -32022 (data.supported includes 2026-07-28)
     and the retry with the DiscoverResult (-32022 retry path);
     'unknown-version' answers every discover with -32022 and a supported
     list purr does not know ('not running', never a legacy fallback);
     'dies-after-list' exits 50ms after the tools/list answer (R08: a call
     later finds the session dead);
   - review 26: 'mute' never answers anything (a start that hangs, to be
     cancelled); 'list-error' answers tools/list with a JSON-RPC error (a
     start that fails after the handshake); 'leaky' makes echo fail with
     the argument value inside the error text ('rpc:' prefix -> JSON-RPC
     error, 'big:' -> a 20000-char JSON-RPC error, else isError); with
     FAKE_MCP_PID_FILE set, the fake writes its pid there at startup, so a
     test can prove the process is gone;
   - STRICT about the modern _meta: every request after discover must carry
     the three _meta keys (io.modelcontextprotocol/protocolVersion,
     .../clientInfo, .../clientCapabilities); a request without them gets a
     -32601 'missing _meta' error, so a client that omits them cannot list
     tools (the test asserts tools were found => _meta was sent);
   - tools/list: echo + fail; tools/call: echo -> text 'echo: <text>',
     fail -> isError result;
   - at startup writes one non-JSON stdout line (X8: dropped and logged) and
     answers one request with a JSON line SPLIT over two writes (X8: the line
     buffer re-joins split chunks).
   - row 59: with an argv entry --require-env-sha256=NAME:<hex>, the fake
     exits at startup (code 3, one stderr line naming NAME, never a value)
     unless the env variable NAME is set and its sha256 is <hex>: a secret
     env value purr resolves in main is proven to reach the process, while
     the test itself only ever passes the hash. */
import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

const MODE = process.argv[2] ?? 'default'
for (const a of process.argv.slice(2)) {
  const m = /^--require-env-sha256=([A-Za-z0-9_-]+):([0-9a-f]{64})$/.exec(a)
  if (!m) continue
  const v = process.env[m[1]]
  if (typeof v !== 'string' || createHash('sha256').update(v).digest('hex') !== m[2]) {
    process.stderr.write(`required env ${m[1]} missing or wrong\n`)
    process.exit(3)
  }
}
const META_V = 'io.modelcontextprotocol/protocolVersion'
const META_INFO = 'io.modelcontextprotocol/clientInfo'
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities'

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const ok = (id, result) => send({ jsonrpc: '2.0', id, result })
const err = (id, code, message, data) => send({
  jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) },
})

const hasMeta = (params) => {
  const meta = params && typeof params === 'object' ? params._meta : undefined
  return !!meta && typeof meta === 'object'
    && typeof meta[META_V] === 'string'
    && meta[META_INFO] !== undefined
    && META_CAPS in meta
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

const discoverResult = {
  resultType: 'discoverResult',
  supportedVersions: ['2026-07-28'],
  capabilities: { tools: {} },
  _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-modern', version: '1.0' } },
  instructions: 'modern fake server',
}

if (process.env.FAKE_MCP_PID_FILE) writeFileSync(process.env.FAKE_MCP_PID_FILE, String(process.pid))

let discoverCount = 0
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (!msg || typeof msg.method !== 'string') return
  const { id, method } = msg
  const params = msg.params ?? {}
  if (MODE === 'mute') return
  if (method === 'server/discover') {
    discoverCount += 1
    if (MODE === 'unknown-version') {
      // -32022 with a supported list purr does NOT know: §4.5 says the server
      // is "not running" with that reason, and purr must NOT fall back
      err(id, -32022, 'Unsupported protocol version', { supported: ['2025-06-18'], requested: '2026-07-28' })
      return
    }
    if (MODE === 'unsupported-version' && discoverCount === 1) {
      // the recognized modern error (§4.5): data.supported, data.requested
      err(id, -32022, 'Unsupported protocol version', { supported: ['2026-07-28'], requested: '2026-07-28' })
      return
    }
    ok(id, discoverResult)
    return
  }
  // every later modern request carries the same three _meta keys (§4.5);
  // the strict fake refuses the rest
  if (!hasMeta(params)) {
    err(id, -32601, 'missing _meta')
    return
  }
  if (method === 'tools/list') {
    if (MODE === 'list-error') {
      err(id, -32603, 'tools/list exploded')
      return
    }
    ok(id, { tools: TOOLS })
    if (MODE === 'dies-after-list') {
      // R08: the server dies right after listing: the run captured the tools
      // while the session was alive, a later call finds it dead
      setTimeout(() => process.exit(0), 50)
    }
    return
  }
  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : ''
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    if (name === 'echo' && MODE === 'leaky') {
      const text = String(args.text ?? '')
      if (text.startsWith('rpc:')) err(id, -32602, `invalid text ${text}`)
      else if (text.startsWith('big:')) err(id, -32603, `big ${text} ${'x'.repeat(20000)}`)
      else ok(id, { content: [{ type: 'text', text: `bad value ${text}` }], isError: true })
    } else if (name === 'echo') {
      ok(id, { content: [{ type: 'text', text: `echo: ${String(args.text ?? '')}` }] })
    } else if (name === 'fail') {
      ok(id, { content: [{ type: 'text', text: 'fail tool exploded' }], isError: true })
    } else {
      err(id, -32601, `unknown tool: ${name}`)
    }
    return
  }
  if (method === 'ping') {
    ok(id, {})
    return
  }
  err(id, -32601, `Method not found: ${method}`)
})

// X8: one non-JSON stdout line at startup (purr drops and logs it) and one
// answer written as TWO stdout chunks (the line buffer must re-join them).
// The startup garbage goes out before the first request arrives, so it cannot
// break a handshake; the split write answers the first ping-like probe only
// if one ever comes - modern servers send no requests, so purr never waits.
process.stdout.write('this is not JSON-RPC\n')
process.stdout.write('{"jsonrpc":"2.0","id":999,')
process.stdout.write('"result":{"split":"chunks"}}\n')