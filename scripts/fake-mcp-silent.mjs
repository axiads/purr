#!/usr/bin/env node
/* Row 26 (extensions design §4.5, §7.1): a FAKE MCP server that NEVER answers
   server/discover - no response at all to the modern probe. §4.5: no answer
   within the probe timeout (10 s, injected smaller in the tests) means legacy,
   so purr must fall back to initialize; this fake completes the legacy
   handshake and serves tools/list + tools/call (echo), which proves the
   timeout fallback really happened instead of the session just failing.
   Never a real third-party server. */
import { createInterface } from 'node:readline'

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const ok = (id, result) => send({ jsonrpc: '2.0', id, result })
const err = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

const TOOLS = [
  {
    name: 'echo',
    description: 'Echoes the text argument back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true },
  },
]

let initialized = false
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (!msg || typeof msg.method !== 'string') return
  const { id, method } = msg
  const params = msg.params ?? {}
  if (method === 'server/discover') {
    // the whole point of this fake: NO answer, ever
    return
  }
  if (method === 'initialize') {
    if (params.protocolVersion !== '2025-11-25' || !params.capabilities
      || !params.clientInfo || params.clientInfo.name !== 'purr') {
      err(id, -32602, 'Unsupported protocol version')
      return
    }
    ok(id, {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-silent', version: '0.1' },
    })
    return
  }
  if (method === 'notifications/initialized') {
    initialized = true
    return
  }
  if (!initialized) return
  if (method === 'tools/list') {
    ok(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : ''
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    if (name === 'echo') {
      ok(id, { content: [{ type: 'text', text: `echo: ${String(args.text ?? '')}` }] })
    } else {
      err(id, -32601, `unknown tool: ${name}`)
    }
    return
  }
  err(id, -32601, `Method not found: ${method}`)
})