#!/usr/bin/env node
/* Row 26 (extensions design §4.5, §7.1): a FAKE MCP server, legacy era (the
   2025-11-25 lifecycle), as a Node script for the unit tests (X9, X11) and
   the runtime check. Never a real third-party server.

   Behaviour:
   - answers server/discover with a -32603 'Internal error': §4.5 says ANY
     other error means legacy, and the fallback MUST NOT be keyed to one code
     (fake-mcp-32601.mjs covers the -32601 one);
   - initialize: requires the exact §4.5 request shape (protocolVersion
     2025-11-25, capabilities {}, clientInfo.name 'purr'); a wrong shape gets
     -32602 'Unsupported protocol version'; the answer carries
     capabilities.tools.listChanged per argv[2] ('1' default, '0' off);
   - after notifications/initialized it sends a ping REQUEST (legacy servers
     may): the test sees 'PING-ANSWERED' on stderr when purr's response to it
     is {"result":{}};
   - tools/list: requires NO _meta on legacy requests (a request carrying
     _meta gets an error, so a client that adds it cannot list); after the
     FIRST list it sends notifications/tools/list_changed; the SECOND list
     writes 'RELISTED' to stderr (only when listChanged is on);
   - argv[4] 'paginate': tools/list answers two pages with a nextCursor
     (R07); argv[4] 'badversion': initialize answers a protocolVersion purr
     does not accept (R05 reject path);
   - after initialized it also sends a sampling/createMessage REQUEST: the
     test sees 'OTHERREQ-32601' on stderr when purr answers it with -32601
     (R06);
   - tools/call: echo -> text 'echo: <text>' (legacy result shape). */
import { createInterface } from 'node:readline'

const LIST_CHANGED = (process.argv[2] ?? '1') === '1'
const DISCOVER_ERROR_CODE = Number(process.argv[3] ?? -32603) || -32603
// argv[4] mode: 'default' | 'badversion' (answers a protocolVersion purr does
// NOT accept) | 'paginate' (tools/list answers two pages with a cursor)
const MODE = process.argv[4] ?? 'default'

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const ok = (id, result) => send({ jsonrpc: '2.0', id, result })
const err = (id, code, message, data) => send({
  jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) },
})
const note = (method) => send({ jsonrpc: '2.0', method })
const stderrNote = (s) => process.stderr.write(s + '\n')

const TOOLS = [
  {
    name: 'echo',
    description: 'Echoes the text argument back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'legacy-note',
    description: 'Returns the legacy marker.',
    inputSchema: { type: 'object', properties: {} },
  },
]

let initialized = false
let listCount = 0

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (!msg || typeof msg !== 'object') return

  // the client's answer to OUR ping request: {"result":{}} proves purr
  // answered ping with the §4.5 shape
  if (msg.id === 'srv-ping-1' && msg.result !== undefined) {
    stderrNote(JSON.stringify(msg.result) === '{}' ? 'PING-ANSWERED' : `PING-BAD-ANSWER ${JSON.stringify(msg.result)}`)
    return
  }
  // R06: the client's answer to our non-ping request must be the -32601 error
  if (msg.id === 'srv-req-2') {
    if (msg.error && msg.error.code === -32601) stderrNote('OTHERREQ-32601')
    return
  }
  if (typeof msg.method !== 'string') return
  const { id, method } = msg
  const params = msg.params ?? {}

  if (method === 'server/discover') {
    // a legacy server does not know the modern probe: any error -> purr falls
    // back to initialize (the fallback is NOT keyed to one code)
    err(id, DISCOVER_ERROR_CODE, 'Method not found')
    return
  }
  if (method === 'initialize') {
    if (params.protocolVersion !== '2025-11-25' || !params.capabilities
      || !params.clientInfo || params.clientInfo.name !== 'purr') {
      err(id, -32602, 'Unsupported protocol version')
      return
    }
    if (MODE === 'badversion') {
      // a protocolVersion purr does NOT accept (§4.5): the client must
      // disconnect with 'unsupported protocol version <v>' in the log
      ok(id, {
        protocolVersion: '2024-01-01',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-legacy-bad', version: '0.1' },
      })
      return
    }
    ok(id, {
      protocolVersion: '2025-11-25',
      capabilities: { tools: { listChanged: LIST_CHANGED } },
      serverInfo: { name: 'fake-legacy', version: '0.1' },
      instructions: 'legacy fake server',
    })
    return
  }
  if (method === 'notifications/initialized') {
    initialized = true
    // a legacy server MAY send requests (§4.5): ping first
    if (LIST_CHANGED) send({ jsonrpc: '2.0', id: 'srv-ping-1', method: 'ping' })
    // R06: and any other request too - purr must answer it with -32601
    // (this fake writes OTHERREQ-32601 when it sees that answer)
    send({ jsonrpc: '2.0', id: 'srv-req-2', method: 'sampling/createMessage' })
    return
  }
  if (!initialized) return
  // legacy requests carry NO _meta keys (§4.5)
  if (params._meta !== undefined) {
    err(id, -32602, 'unexpected _meta on a legacy request')
    return
  }
  if (method === 'tools/list') {
    listCount += 1
    if (MODE === 'paginate') {
      // R07: page 1 carries a nextCursor; the request WITH the cursor gets
      // the rest - the session must merge both pages into one tool list
      if (params.cursor === 'pg2') {
        ok(id, { tools: [TOOLS[1]] })
        return
      }
      ok(id, { tools: [TOOLS[0]], nextCursor: 'pg2' })
      return
    }
    if (listCount >= 2) stderrNote('RELISTED')
    ok(id, { tools: TOOLS })
    if (listCount === 1 && LIST_CHANGED) note('notifications/tools/list_changed')
    return
  }
  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : ''
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    if (name === 'echo') {
      ok(id, { content: [{ type: 'text', text: `echo: ${String(args.text ?? '')}` }] })
    } else if (name === 'legacy-note') {
      ok(id, { content: [{ type: 'text', text: 'legacy marker' }] })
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