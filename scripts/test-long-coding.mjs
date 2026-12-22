import { checkpointFixture } from './checkpoint-fixture.mjs'
/** Regression coverage for the long-coding audit fixes. Every probe now
 * requires corrected behavior; failures exit nonzero. No model,
 * network service other than a local fake, or real user profile is used.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { connectCdpPage } from './cdp-client.mjs'
import { appEnv, createProcessTracker, pickFreePort } from './runtime-harness.mjs'
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'

const temp = await fs.mkdtemp(join(tmpdir(), 'purr-long-coding-audit-'))
const profile = join(temp, 'profile')
const work = join(temp, 'work')
await fs.mkdir(profile)
await fs.mkdir(work)
process.env.PURR_TEST_HIDDEN = '1'
process.env.PURR_TEST_NO_AUTO_PROBE = '1'
const stub = 'data:text/javascript;base64,' + Buffer.from(`
${fakeSecretStorageSource}
export const app = { getPath: () => ${JSON.stringify(profile)}, getVersion: () => 'audit', getLocale: () => 'en' }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const shell = { openPath: async () => '' }
`).toString('base64')
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'electron') return { url: stub, shortCircuit: true }
  try { return next(specifier, context) } catch (error) {
    if (specifier.startsWith('.') && !/\.(ts|mjs|js|json)$/.test(specifier)) return next(specifier + '.ts', context)
    throw error
  }
} })
const context = await import('../src/main/domains/agent-runtime/internal/context.ts')
const { contextSafetyTokens, TOKEN_ESTIMATE_DIVISOR } = await import('../src/shared/contextPolicy.ts')
const summary = await import('../src/shared/summary.ts')
const { systemPrompt } = await import('../src/main/domains/agent-runtime/internal/prompts.ts')
const { resolveParams } = await import('../src/shared/modelConfig.ts')
const { VerificationTracker } = await import('../src/main/domains/agent-runtime/internal/plan.ts')
const { decideTurn, createTurnState } = await import('../src/main/domains/agent-runtime/internal/turn.ts')
const { runShell } = await import('../src/main/domains/agent-runtime/internal/tools/shellTools.ts')
const store = await import('../src/main/domains/memory/internal/store.ts')
const loop = await import('../src/main/domains/agent-runtime/internal/loop.ts')
/** Remove a tree, retrying while a still-settling async write recreates a
    file inside it (a done event can fire before the continuity save lands).
    A plain fs.rm then dies on rmdir with ENOTEMPTY. */
async function rmRetry(path, attempts = 20) {
  for (let attempt = 0; ; attempt++) {
    try { await fs.rm(path, { recursive: true, force: true }); return }
    catch (e) {
      if (attempt >= attempts || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(e?.code)) throw e
      await delay(50)
    }
  }
}
const results = []
function observed(id, details) { results.push({ id, ...details }); console.log(`${id}: ${JSON.stringify(details)}`) }
let script = []
let requests = []
let summaries = 0
let reportedPromptTokens
let summaryDelayMs = 0
let summaryActive = false
let summaryAborted = false
const children = createProcessTracker()
process.once('exit', () => children.stopAllSync())
const provider = createServer(async (req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'audit-model' }] }))
    return
  }
  if (!req.url.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return }
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  const isSummary = body.messages[0]?.content === summary.SUMMARY_PROMPT
  let reply
  if (isSummary) {
    summaries++
    summaryActive = true
    res.once('close', () => { if (!res.writableFinished) summaryAborted = true })
    if (summaryDelayMs) await delay(summaryDelayMs)
    reply = checkpointFixture('Earlier file bodies are available in the original run transcript.')
    summaryActive = false
  }
  else {
    requests.push(body)
    reply = JSON.stringify(script[Math.min(requests.length - 1, script.length - 1)])
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }], ...(reportedPromptTokens !== undefined && !isSummary ? { usage: { prompt_tokens: reportedPromptTokens } } : {}) })}\n\ndata: [DONE]\n\n`)
})
const tool = (name, args) => ({ tool: name, args })
const shellContext = { workFolder: work, attachedFiles: [], mode: 'code', protectedPaths: [] }
async function runScenario(steps, onEvent, resume = false) {
  if (!resume) await rmRetry(join(profile, 'agent-history'))
  script = steps
  requests = []
  summaries = 0
  let id
  const events = await new Promise((ok, fail) => {
    const timer = setTimeout(() => { if (id) loop.stopAgentRun(id); fail(new Error('Audit scenario exceeded 15 seconds')) }, 15000)
    const collected = []
    id = loop.startAgentRun({ sessionId: 'audit-session', prompt: 'Inspect the source files and finish the task.', filePaths: [] }, (event) => {
      collected.push(event)
      onEvent?.(event, id)
      if (event.kind === 'done' || event.kind === 'error' && event.fatal) { clearTimeout(timer); ok(collected) }
    })
  })
  await delay(10)
  return { events, requests: structuredClone(requests), summaries }
}

try {
  // LC-01: the allocated output and every retry fit the effective window.
  const params = resolveParams(undefined, null, undefined, 'agent')
  params.maxTokens = context.allocateTurnTokens(8192, 1024, params.maxTokens)
  const budget = context.contextBudget(8192, 1024, params.maxTokens)
  const accepted = context.compactMessages([{ role: 'system', content: 's'.repeat(8000) }, { role: 'user', content: 'u'.repeat(4000) }], { protectedHead: 1, budget, divisor: 4 })
  assert.equal(accepted.overBudget, false)
  assert.ok(accepted.tokensAfter + params.maxTokens + budget.reserveTokens <= budget.windowTokens)
  const retry = [...accepted.messages, { role: 'system', content: 'Correct the tool call. '.repeat(100) }]
  const retryTokens = context.fitTurnTokens(retry, budget, 65536, 4)
  assert.ok(context.estimateTokens(retry, 4) + retryTokens + 1024 <= 8192)
  assert.equal(context.contextBudget(512, 1024, 2048).usableTokens, 0)
  const largeTaskOutput = context.allocateTurnTokens(8192, 1024, 8192, 5000)
  assert.ok(largeTaskOutput >= 64 && 5000 + largeTaskOutput + 1024 <= 8192, 'large protected tasks retain honest reply capacity')
  observed('LC-01', { acceptedPromptTokens: accepted.tokensAfter, requestedOutputTokens: params.maxTokens, modelWindow: budget.windowTokens, reservedOutputTokens: budget.turnTokens })

  // LC-02: bounded notes are included in returned token accounting.
  const messages = [{ role: 'system', content: 's'.repeat(400) }, { role: 'user', content: 'Task' }]
  for (let i = 0; i < 3; i++) messages.push({ role: 'assistant', content: JSON.stringify(tool('read_file', { path: `${i}.ts` })) }, { role: 'user', content: `OBSERVATION from read_file:\n${'x'.repeat(i === 0 ? 5000 : 400)}` })
  const notesState = { baseSystem: messages[0].content, notes: null, calls: 0 }
  const withNotes = await summary.compactWithNotes(messages, { protectedHead: 1, budget: context.contextBudget(4096, 1024, 2048), divisor: 4 }, notesState, async () => checkpointFixture('A bounded checkpoint including the latest result.'), context)
  const actual = context.estimateTokens(withNotes.messages, 4)
  assert.equal(withNotes.overBudget, false)
  assert.equal(withNotes.tokensAfter, actual)
  assert.ok(actual <= 1024)
  observed('LC-02', { reportedTokens: withNotes.tokensAfter, actualEstimatedTokensAfterNotes: actual, usableTokens: 1024, reportedOverBudget: withNotes.overBudget })

  // LC-03: a failed check retains its failure and cannot silently verify edits.
  const failScript = join(work, 'failed-check.mjs')
  await fs.writeFile(failScript, 'console.error("A test failed"); process.exit(1)')
  await fs.writeFile(join(work, 'package.json'), JSON.stringify({ scripts: { test: 'node failed-check.mjs' } }))
  const failed = await runShell(shellContext, { command: 'npm test' })
  const tracker = new VerificationTracker()
  tracker.afterTool('write_file', true)
  tracker.afterTool('run_shell', failed.ok, 'npm test', failed)
  assert.ok(failed.observation.includes('code 1'))
  assert.equal(failed.ok, false)
  assert.equal(failed.exitCode, 1)
  const checkDecision = tracker.beforeAnswer()
  assert.equal(checkDecision, 'nudge')
  assert.ok(tracker.finalWarning().includes('failed'))
  tracker.afterTool('list_files', true)
  assert.ok(tracker.finalWarning().includes('failed'))
  tracker.afterTool('run_shell', true, 'git status', { executed: true, exitCode: 0 })
  tracker.afterTool('run_shell', true, 'npm run lint', { executed: true, exitCode: 0 })
  assert.ok(tracker.finalWarning().includes('failed'), 'unrelated passing checks cannot hide a failed test')
  observed('LC-03', { shellExitCode: 1, toolOk: failed.ok, beforeAnswer: checkDecision, warning: tracker.finalWarning(), note: 'Failed checks remain explicit and cannot be cleared by a directory listing.' })

  // LC-04: multiple native calls require a one-call corrective retry.
  const turn = createTurnState()
  turn.toolCalls = [{ id: 'one', name: 'read_file', arguments: '{"path":"a.ts"}' }, { id: 'two', name: 'read_file', arguments: '{"path":"b.ts"}' }]
  const decision = decideTurn(turn, ['read_file'])
  assert.equal(decision.kind, 'invalid')
  const unrelated = new VerificationTracker()
  unrelated.afterTool('write_file', true, undefined, { args: { path: 'a.ts' } })
  unrelated.afterTool('read_file', true, undefined, { args: { path: 'other.ts' } })
  assert.equal(unrelated.beforeAnswer(), 'nudge')
  unrelated.afterTool('read_file', true, undefined, { args: { path: 'a.ts' } })
  assert.equal(unrelated.finalWarning(), null)
  unrelated.afterTool('edit_file', true, undefined, { args: { path: 'a.ts' } })
  assert.equal(unrelated.beforeAnswer(), 'nudge', 'each new change gets its own verification nudge')
  observed('LC-04', { returnedCalls: turn.toolCalls.length, decision: decision.kind, note: 'Surplus calls are rejected before execution and receive the one-call corrective retry.' })

  await new Promise((ok) => provider.listen(0, '127.0.0.1', ok))
  await fs.writeFile(join(profile, 'purr-data.json'), JSON.stringify({ version: 3, currentId: 'audit-session', sessions: [{ id: 'audit-session', title: 'Audit', files: [], messages: [], workFolder: work }], projects: [], selectedProvider: 'audit', selectedModel: 'audit-model', settings: { contextReserveTokens: 65536, speedDivisor: 64, computerAccess: false, permMode: 'bypass', memoryAuto: false, checkUpdates: false, endpoints: [{ id: 'audit', kind: 'openai', label: 'Audit', baseUrl: `http://127.0.0.1:${provider.address().port}` }], modelConfigs: [{ key: 'audit::audit-model', contextWindow: 8192, agentTurnTokens: 512, reasoning: 'off' }] } }))
  await store.loadState()
  await store.recordApprovals({ roots: [work] })
  // A real server count must constrain the next request even when the text
  // fallback alone would fit. Legacy tuning values cannot break auto planning.
  await fs.writeFile(join(work, 'tiny.txt'), 'A small file.')
  reportedPromptTokens = 7800
  const measured = await runScenario([tool('read_file', { path: 'tiny.txt' }), { answer: 'Done.' }])
  reportedPromptTokens = undefined
  assert.equal(measured.requests.length, 1, 'a measured full context must not send another request')
  assert.ok(measured.events.some((event) => event.kind === 'step_end' && event.detail === 'context budget exhausted'))
  results.find((result) => result.id === 'LC-01').serverUsageBudgetVerified = true
  results.find((result) => result.id === 'LC-01').legacyTuningIgnored = true
  reportedPromptTokens = 1000
  const noUsage = await runScenario([tool('read_file', { path: 'tiny.txt' }), { answer: 'Done.' }], (event) => {
    if (event.kind === 'tool_call') reportedPromptTokens = undefined
  })
  assert.equal(noUsage.requests.length, 2)
  assert.equal(noUsage.events.find((event) => event.kind === 'done')?.stats.promptTokens, undefined,
    'an unmeasured final turn must not display an old server count')
  for (const name of ['a.ts', 'b.ts', 'c.ts']) {
    await fs.writeFile(join(work, name), Array.from({ length: 170 }, (_, i) => i === 60 ? `IMPORTANT_SOURCE_ONLY_${name[0].toUpperCase()}_DETAIL` : `line ${String(i).padStart(3, '0')}: source material content`).join('\n'))
  }
  const repeated = await runScenario([tool('read_file', { path: 'a.ts' }), tool('read_file', { path: 'b.ts' }), tool('read_file', { path: 'c.ts' }), tool('read_file', { path: 'a.ts' }), { answer: 'Audit complete.' }])
  const last = repeated.requests.at(-1)?.messages ?? []
  // Every actual model request, including after compaction, fits its window.
  for (const request of repeated.requests) assert.ok(context.estimateTokens(request.messages) + request.max_tokens + 512 <= 8192)
  assert.ok(repeated.requests[1].messages.some((m) => m.content.includes('IMPORTANT_SOURCE_ONLY_A_DETAIL')), 'the original read really included the source detail')
  const aFullBody = last.some((m) => m.content.includes('IMPORTANT_SOURCE_ONLY_A_DETAIL'))
  assert.equal(aFullBody, true, 'the lost a.ts body is re-read when requested again')
  const aCompacted = last.filter((m) => m.content.includes('OBSERVATION from read_file (compacted)'))
  observed('LC-05', { modelTurns: repeated.requests.length, summaryCalls: repeated.summaries, duplicateReadRefused: last.some((m) => m.content.includes('Already shown above')), compactedObservations: aCompacted.length, fullReadBodyStillInContext: aFullBody, finalObservations: last.filter((m) => m.content.startsWith('OBSERVATION')).map((m) => m.content.slice(0, 180)) })

  // LC-06: Stop ends the foreground process tree before emitting done.
  const lateScript = join(work, 'late-write.mjs')
  const grandchildScript = join(work, 'late-grandchild.mjs')
  await fs.writeFile(grandchildScript, 'import fs from "node:fs"; fs.writeFileSync("started", String(process.pid)); setTimeout(() => fs.writeFileSync("late-write", "after stop"), 600)')
  await fs.writeFile(lateScript, `import { spawn } from 'node:child_process'; spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'inherit' }); setTimeout(() => {}, 5000)`)

  let stopTask
  const stopped = await runScenario([tool('run_shell', { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(lateScript)}` }), { answer: 'Finished.' }], (event, id) => {
    if (event.kind !== 'tool_call' || stopTask) return
    stopTask = (async () => {
      for (let i = 0; i < 100; i++) {
        if (await fs.stat(join(work, 'started')).then(() => true, () => false)) { loop.stopAgentRun(id); return }
        await delay(10)
      }
      throw new Error('Shell did not start')
    })()
  })
  await stopTask
  const atTerminal = await fs.stat(join(work, 'late-write')).then(() => true, () => false)
  await delay(750)
  const afterStop = await fs.stat(join(work, 'late-write')).then(() => true, () => false)
  assert.equal(atTerminal, false)
  assert.equal(afterStop, false)
  observed('LC-06', { terminalSummary: stopped.events.find((e) => e.kind === 'done')?.summary, fileExistedAtTerminal: atTerminal, fileWrittenAfterStop: afterStop })

  const failedRun = await runScenario([
    tool('write_file', { path: 'changed.txt', content: 'changed by the regression test' }),
    tool('run_shell', { command: 'npm test' }),
    { answer: 'All checks passed.' },
    { answer: 'All checks passed.' },
  ])
  const failedSummary = failedRun.events.find((event) => event.kind === 'done')?.summary ?? ''
  assert.ok(failedSummary.includes('Verification warning: a project check failed'))
  assert.ok(failedRun.events.some((event) => event.kind === 'error' && !event.fatal && event.message.includes('code 1')))
  assert.ok(failedRun.events.some((event) => event.kind === 'step_end' && event.tool === 'run_shell' && event.ok === false))
  results.find((result) => result.id === 'LC-03').realLoopWarningVerified = true

  // Continue an interrupted actual run with its failed check and accepted steering.
  const interrupted = await runScenario([
    tool('write_file', { path: 'resume.txt', content: 'Persisted change' }),
    tool('read_file', { path: 'resume.txt' }),
    tool('run_shell', { command: 'npm test' }),
    { answer: 'Not reached.' },
  ], (event, id) => {
    if (event.kind === 'tool_call' && event.call.name === 'write_file') assert.equal(loop.steerAgentRun(id, 'PERSISTED_CORRECTION_KEEP_PUBLIC_API'), true)
    if (event.kind === 'step_end' && event.tool === 'run_shell') loop.stopAgentRun(id)
  })
  assert.equal(interrupted.events.find((event) => event.kind === 'done')?.summary, 'Stopped by user.')
  const resumed = await runScenario([{ answer: 'All checks passed.' }, { answer: 'All checks passed.' }], undefined, true)
  assert.ok(resumed.requests[0].messages.some((message) => message.content.includes('PERSISTED_CORRECTION_KEEP_PUBLIC_API')))
  assert.ok(resumed.requests[0].messages.some((message) => message.content.includes('npm test')))
  assert.ok(resumed.requests[0].messages.some((message) => message.content.includes('Persisted change')), 'the recent original observation is reconstructed, not just its summary')
  assert.ok(resumed.events.find((event) => event.kind === 'done')?.summary.includes('Verification warning: a project check failed'))
  results.find((result) => result.id === 'LC-03').interruptedRunContinuityVerified = true

  const { compactSession, cancelSessionCompaction } = await import('../src/main/domains/agent-runtime/internal/sessionCompact.ts')
  const owned = compactSession({ sessionId: 'audit-session', upTo: 0, manual: true, requestId: 'scope-check' }, 11)
  assert.equal(cancelSessionCompaction('scope-check', 12), false)
  assert.equal(cancelSessionCompaction('scope-check', 11), true)
  assert.equal((await owned).skipped, 'cancelled')
  assert.equal(cancelSessionCompaction('scope-check', 11), false, 'completed entries are released')

  // LC-07: a bounded working set survives 1000 tool turns with repeated checkpoint refreshes.
  const growth = []
  for (const window of [8192, 32768]) {
    const baseSystem = systemPrompt(shellContext)
    let conversation = [{ role: 'system', content: baseSystem }, { role: 'user', content: 'Inspect the code and implement all requirements.' }]
    const state = { baseSystem, notes: null, calls: 0 }
    const opts = { protectedHead: 1, budget: context.contextBudget(window, contextSafetyTokens(window), 512), divisor: TOKEN_ESTIMATE_DIVISOR }
    let endedAt = null
    for (let turn = 1; turn <= 1000; turn++) {
      const compact = await summary.compactWithNotes(conversation, opts, state, async () => checkpointFixture('A short durable note about previous work.'), context)
      conversation = compact.messages
      if (compact.overBudget) { endedAt = turn; break }
      conversation.push({ role: 'assistant', content: JSON.stringify(tool('read_file', { path: `src/file-${turn}.ts` })) }, { role: 'user', content: `OBSERVATION from read_file:\nContent of src/file-${turn}.ts (120 lines):\n${'Useful source material. '.repeat(180)}` })
    }
    growth.push({ windowTokens: window, exhaustedBeforeTurn: endedAt, summaryCalls: state.calls, retainedMessages: conversation.length })
  }
  assert.ok(growth.every((run) => run.exhaustedBeforeTurn === null && run.summaryCalls > 3))
  observed('LC-07', { runs: growth, note: 'Repeated validated checkpoints using the actual prompt and compaction functions; not a model-quality benchmark.' })

  if (process.argv.includes('--ui')) {
    summaryDelayMs = 1500
    script = [{ answer: 'UI audit complete.' }]
    requests = []
    const uiProfile = join(temp, 'ui-profile')
    await fs.mkdir(uiProfile)
    const session = { id: 'ui-audit', title: 'UI audit', created: 1700000000000, files: [], workFolder: null, messages: Array.from({ length: 60 }, (_, i) => ({ kind: 'text', role: i % 2 ? 'agent' : 'user', text: `Earlier message ${i}: ` + 'Context for a long coding session. '.repeat(15) })) }
    await fs.writeFile(join(uiProfile, 'purr-data.json'), JSON.stringify({ version: 3, currentId: session.id, sessions: [session], projects: [], selectedProvider: 'audit', selectedModel: 'audit-model', settings: { contextReserveTokens: 65536, speedDivisor: 64, computerAccess: false, setupDismissed: true, setupCompleted: true, memoryAuto: false, checkUpdates: false, endpoints: [{ id: 'audit', kind: 'openai', label: 'Audit', baseUrl: `http://127.0.0.1:${provider.address().port}` }], modelConfigs: [{ key: 'audit::audit-model', contextWindow: 8192, agentTurnTokens: 512, reasoning: 'off' }] } }))
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const binary = join(root, 'node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron')
    const port = await pickFreePort()
    const env = appEnv(temp)
    env.DISPLAY ||= ':0'
    env.PURR_TEST_NO_AUTO_PROBE = '1'
    const child = children.spawnTracked(binary, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${uiProfile}`, '--no-sandbox'], { cwd: root, env })
    const cdp = await connectCdpPage(port, child)
    try {
      const until = async (predicate) => {
        const deadline = Date.now() + 10000
        while (Date.now() < deadline) { if (await predicate()) return; await delay(10) }
        throw new Error('UI audit condition timed out')
      }
      await until(() => cdp.evaluate("!!document.querySelector('#messages > [data-msg-index]') && !!window.purr"))
      await until(() => cdp.evaluate("!!document.querySelector('[data-role=\"engine-online\"].ok')"))
      await cdp.evaluate("document.querySelector('#composerInput').value = 'Continue the coding task'; document.querySelector('#composerInput').dispatchEvent(new Event('input', { bubbles: true }))")
      await until(() => cdp.evaluate("!document.querySelector('#btnSend').disabled"))
      await cdp.evaluate("document.querySelector('#btnSend').click()")
      await until(() => summaryActive)
      const ui = await cdp.evaluate(`({ runningCard: !!document.querySelector('.run-card[data-status="running"]'), stopVisible: getComputedStyle(document.querySelector('#btnStopRun')).display !== 'none', sendDisabled: document.querySelector('#btnSend').disabled })`)
      assert.equal(ui.runningCard, true)
      assert.equal(ui.stopVisible, true)
      assert.equal(ui.sendDisabled, true)
      await cdp.evaluate("document.querySelector('#btnStopRun').click()")
      await until(() => cdp.evaluate("document.querySelector('.run-card')?.dataset.status === 'stopped'"))
      await until(() => summaryAborted)
      assert.equal(requests.length, 0, 'cancelling initial compaction must not start an agent request')
      await until(() => !summaryActive)
      summaryAborted = false
      const beforeManual = summaries
      await cdp.evaluate("document.querySelector('#composerInput').value = '/compact'; document.querySelector('#composerInput').dispatchEvent(new Event('input', { bubbles: true }))")
      await until(() => cdp.evaluate("!document.querySelector('#btnSend').disabled"))
      await cdp.evaluate("document.querySelector('#btnSend').click()")
      await until(() => summaries > beforeManual)
      assert.equal(await cdp.evaluate("getComputedStyle(document.querySelector('#btnStopRun')).display !== 'none'"), true)
      await cdp.evaluate("document.querySelector('#btnStopRun').click()")
      await until(() => summaryAborted)
      await until(() => cdp.evaluate("getComputedStyle(document.querySelector('#btnStopRun')).display === 'none'"))
      assert.equal(requests.length, 0)
      observed('LC-08', { ...ui, summaryRequestInProgress: summaryActive, agentRequestsAfterStop: requests.length, manualCompactionCancelled: summaryAborted, note: 'Stop cancels initial compaction without launching the agent.' })
      await until(() => !summaryActive)
      assert.equal(await cdp.evaluate("!!document.querySelector('#setReserve, #setDivisor, #agentAdvanced')"), false)
      summaryDelayMs = 0
      reportedPromptTokens = 2100
      await cdp.evaluate("document.querySelector('#composerInput').value = 'Answer briefly'; document.querySelector('#composerInput').dispatchEvent(new Event('input', { bubbles: true }))")
      await until(() => cdp.evaluate("!document.querySelector('#btnSend').disabled"))
      await cdp.evaluate("document.querySelector('#btnSend').click()")
      await until(() => cdp.evaluate("document.querySelector('#composerCtx').getAttribute('aria-label')?.includes('measured')"))
      await cdp.evaluate("document.querySelector('#composerInput').value = 'A new draft'; document.querySelector('#composerInput').dispatchEvent(new Event('input', { bubbles: true }))")
      await until(() => cdp.evaluate("document.querySelector('#composerCtx').getAttribute('aria-label')?.includes('estimate')"))
      await cdp.evaluate("document.querySelector('#composerInput').value = ''; document.querySelector('#composerInput').dispatchEvent(new Event('input', { bubbles: true }))")
      await until(() => cdp.evaluate("document.querySelector('#composerCtx').getAttribute('aria-label')?.includes('measured')"))
      await cdp.evaluate("document.querySelector('#btnReason').click(); document.querySelector('#reasonMenu [data-reason=high]').click()")
      await until(() => cdp.evaluate("document.querySelector('#composerCtx').getAttribute('aria-label')?.includes('estimate')"))
      results.find((result) => result.id === 'LC-08').automaticContextUiVerified = true
      reportedPromptTokens = undefined

    } finally { cdp.close() }
  }

  const reportArg = process.argv.slice(2).find((arg) => !arg.startsWith('--'))
  const output = resolve(reportArg ?? join(tmpdir(), `purr-long-coding-check-${process.pid}.json`))
  await fs.mkdir(dirname(output), { recursive: true })
  await fs.writeFile(output, JSON.stringify({ measuredAt: new Date().toISOString(), scope: 'Deterministic reproductions and local scripted provider; no real-model quality evaluation.', results }, null, 2) + '\n')
  console.log(`LONG_CODING_CHECKS_PASSED (${results.length}); ${output}`)
} finally {
  await children.stopTracked()
  provider.closeAllConnections()
  if (provider.listening) await new Promise((ok) => provider.close(ok))
  await store.pendingStoreWrites()
  await rmRetry(temp)
}
