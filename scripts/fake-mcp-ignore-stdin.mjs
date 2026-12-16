#!/usr/bin/env node
/* Row 26 (extensions design §4.2, §7.1 X12): a FAKE MCP server that IGNORES
   stdin - it answers the modern probe and tools/list, but when stdin closes
   it does NOT exit, and it ignores SIGTERM too. Only SIGKILL can end it.
   argv[2]: a marker file the fake appends to ('stdin-end' when stdin closes,
   'sigterm' when SIGTERM arrives), so the test can prove the shutdown
   sequence ran: close stdin -> wait -> SIGTERM -> wait -> SIGKILL.
   Never a real third-party server. */
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'

const MARKER_FILE = process.argv[2] ?? ''
const append = (s) => {
  if (!MARKER_FILE) return
  try { appendFileSync(MARKER_FILE, s) } catch { /* the test reads it later */ }
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')

process.stdin.on('end', () => {
  append('stdin-end\n')
  // and that is all: no exit, the timers below keep the loop alive
})
process.on('SIGTERM', () => {
  append('sigterm\n')
  // ignored: only SIGKILL ends this process
})

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (!msg || typeof msg.method !== 'string') return
  const { id, method } = msg
  if (method === 'server/discover') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        resultType: 'discoverResult',
        supportedVersions: ['2026-07-28'],
        capabilities: {},
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-ignore-stdin', version: '0.1' } },
      },
    })
    return
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: [{ name: 'stubborn', description: 'Never dies on its own.', inputSchema: { type: 'object', properties: {} } }] } })
    return
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
})

// keep the event loop alive no matter what stdin does
setInterval(() => {}, 1000)