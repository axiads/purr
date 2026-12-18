#!/usr/bin/env node
/** Local, synthetic checkpoint smoke evaluation. Does not edit a project or
 * represent a full coding evaluation. No downloads or endpoint reconfiguration. */
import { registerHooks } from 'node:module'
import { promises as fs } from 'node:fs'
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (specifier.startsWith('.') && !/\.(ts|mjs|js|json)$/.test(specifier)) return next(specifier + '.ts', context)
    throw error
  }
} })
const baseUrl = process.argv[2] ?? 'http://127.0.0.1:8080'
const base = new URL(baseUrl)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw new Error('This evaluation only uses local endpoints.')
const models = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(3000) }).then((response) => response.json())
const model = process.argv[3] ?? models.data?.[0]?.id
if (!model) throw new Error('No local model is available.')
const { buildSummaryRequest, cleanSummary } = await import('../src/shared/summary.ts')
const { callSummaryModel } = await import('../src/main/domains/agent-runtime/internal/summary.ts')
const rounds = [
  ['user: Add retry handling to src/client.ts. Never change the public API; keep MAX_RETRIES=3.', 'tool: read_file src/client.ts: request retry currently missing.', 'tool: write_file src/client.ts succeeded. npm test exited 1: expected 409, got 500.'],
  ['user: Only retry HTTP 409, never retry HTTP 500.', 'tool: edit_file src/client.ts succeeded: retry only 409. npm test exited 0: 12 tests passed.'],
  ['tool: New discovery in src/storage.ts: the retry operation must be idempotent.', 'tool: src/client.ts was changed after the last passing test; this new change has not been verified.'],
]
let previous = null
const results = []
for (let index = 0; index < rounds.length; index++) {
  const started = Date.now()
  const raw = await callSummaryModel({ provider: { id: 'local-eval', kind: 'openai', label: 'Local evaluation', baseUrl }, model,
    messages: buildSummaryRequest(previous, rounds[index], 22000), requestId: `compaction-eval-${process.pid}-${index}`, budgetWindow: 8192, timeoutMs: 45000 })
  const checkpoint = raw ? cleanSummary(raw) : null
  results.push({ round: index + 1, durationMs: Date.now() - started, accepted: !!checkpoint, chars: checkpoint?.length ?? 0,
    keepsPublicApi: checkpoint ? /public.*api/i.test(checkpoint) : false,
    keepsRetryLimit: checkpoint ? /MAX_RETRIES.{0,10}3/.test(checkpoint) : false,
    mentionsLatestEvidence: checkpoint ? index === 0 ? /409/.test(checkpoint) && /500/.test(checkpoint) : index === 1 ? /12/.test(checkpoint) && /409/.test(checkpoint) : /idempoten/i.test(checkpoint) && /(?:not.*verif|unverif|not.*test|untest|needs?.*test)/i.test(checkpoint) : false,
    checkpoint })
  if (!checkpoint) break
  previous = checkpoint
}
const report = { measuredAt: new Date().toISOString(), model, scope: 'Local checkpoint smoke evaluation at an 8k planning budget; not a coding success benchmark.', results }
const output = process.argv[4] ?? '/tmp/purr-checkpoint-local-eval.json'
await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n')
process.stdout.write(JSON.stringify({ model, rounds: results.map(({ checkpoint, ...result }) => result), output }) + '\n')
