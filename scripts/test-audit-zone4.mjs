#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 55 (audit fixes, zone 4: UI state, setup wizard, runtime lifecycle).
 * Regression tests for the confirmed findings of AUDIT-4-lifecycle.md that
 * belong to zone 4 (F1 is the providers zone):
 *
 *   Z4-F2  deleting a session mid-run stops its agent runs, and a terminal
 *          event of a run whose session is gone still resets the engine
 *          (Send works again): the pure rules of shared/runLifecycle.ts and
 *          their wiring in the renderer.
 *   Z4-F3  main drops a finished run id from runsBySender.
 *   Z4-F4  the setup manager keeps at most FINISHED_TASKS_KEPT finished task
 *          records; a running task is never dropped.
 *   Z4-F5  a pending persist debounce is flushed on beforeunload and the
 *          quit waits for the queued store write.
 *   Z4-F6  killAllNow SIGKILLs an engine that ignores SIGTERM after the grace.
 *
 * Every check has a positive control. Temporary directories and ephemeral
 * local ports only; no network; the owner's profile is never touched.
 * Run: node scripts/test-audit-zone4.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => '/tmp/purr-stub-userdata', isPackaged: false }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const shell = {}
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* let the original error propagate */
        }
      }
      throw e
    }
  },
})

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const src = (p) => readFileSync(join(root, p), 'utf8')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

/** The body of the function whose header starts at `header`. */
function bodyOf(text, header) {
  const i = text.indexOf(header)
  if (i < 0) return ''
  const open = text.indexOf('{', i + header.length - 1)
  let depth = 0
  for (let j = open; j < text.length; j++) {
    if (text[j] === '{') depth++
    else if (text[j] === '}' && --depth === 0) return text.slice(open, j + 1)
  }
  return ''
}

/* ================= Z4-F2: session deleted mid-run ================= */

await check('Z4-F2a: isTerminalAgentEvent / runIdsOfSession (pure rules)', async () => {
  const { isTerminalAgentEvent, runIdsOfSession } = await import('../src/shared/runLifecycle.ts')
  assert.equal(isTerminalAgentEvent({ kind: 'done' }), true)
  assert.equal(isTerminalAgentEvent({ kind: 'error', fatal: true }), true)
  assert.equal(isTerminalAgentEvent({ kind: 'error', fatal: false }), false)
  assert.equal(isTerminalAgentEvent({ kind: 'step' }), false)
  assert.equal(isTerminalAgentEvent(null), false)
  const runs = new Map([['r1', { sessionId: 'a' }], ['r2', { sessionId: 'b' }], ['r3', { sessionId: 'a' }]])
  assert.deepEqual(runIdsOfSession(runs, 'a'), ['r1', 'r3'])
  assert.deepEqual(runIdsOfSession(runs, 'zzz'), [])
})

await check('Z4-F2b: the renderer ends a gone-session run on its terminal event and stops runs of a deleted session', async () => {
  const s = src('src/renderer/src/domains/chat/internal/agentRuns.ts')
  const h = bodyOf(s, 'function handleAgentEvent(ev: AgentEvent): void {')
  assert.ok(h.length > 0, 'handleAgentEvent not found')
  // the session lookup no longer returns before the terminal handling
  const gone = h.slice(h.indexOf('if (!s) {'), h.indexOf('applyAgentEvent('))
  assert.ok(gone.length > 0 && !/if \(!s\) return\s*\n/.test(h), 'handleAgentEvent still returns at once for a gone session')
  assert.ok(/isTerminalAgentEvent\(ev\)/.test(gone), 'no terminal check in the gone-session branch')
  assert.ok(/engine\.running = false/.test(gone), 'the gone-session branch does not reset engine.running')
  assert.ok(/agentRuns\.delete\(ev\.runId\)/.test(gone), 'the gone-session branch leaks the agentRuns entry')
  assert.ok(/updateSendState\(\)/.test(gone), 'the gone-session branch does not refresh Send')
  // deleting a session stops its runs (bus listener in the chat domain)
  const del = s.slice(s.indexOf("on('session:deleted'"))
  assert.ok(del.length > 0 && /runIdsOfSession\(agentRuns, id\)/.test(del.slice(0, 300)) && /api\.agent\.stop\(/.test(del.slice(0, 300)),
    'no session:deleted listener stopping the deleted session\'s runs')
  // positive control: the workspace still emits the event on deletion
  assert.ok(/emit\('session:deleted', \{ id \}\)/.test(src('src/renderer/src/domains/workspace/internal/sessions.ts')))
})

/* ================= Z4-F3: runsBySender pruning ================= */

await check('Z4-F3: main drops a run id from senderRuns on its terminal event', async () => {
  const m = src('src/main/index.ts')
  const start = m.slice(m.indexOf("ipcMain.handle('agent:start'"), m.indexOf("ipcMain.handle('agent:confirm'"))
  assert.ok(start.length > 0, 'agent:start handler not found')
  assert.ok(/isTerminalAgentEvent\(agentEv\)/.test(start), 'the send callback does not detect the end of the run')
  assert.ok(/senderRuns\.untrack\(wcId, trackedRunId\)/.test(start), 'a finished run id is never removed')
  // a run that ends before startAgentRun returns is never tracked
  assert.ok(/if \(!ended\) \{\s*trackedRunId = runId\s*senderRuns\.track\(wc, runId, route\)/.test(start), 'runs are not tracked while alive')
  // behaviour of the registry (integration of zone 3's SenderRuns with zone 4's pruning)
  const { EventEmitter } = await import('node:events')
  const { SenderRuns } = await import('../src/main/domains/agent-runtime/internal/senderRuns.ts')
  const stopped = []
  let runs = null
  // the stop ends the run synchronously and its terminal event untracks it while stopAll iterates
  runs = new SenderRuns((id) => { stopped.push(id); runs.untrack(1, id) })
  const wc = Object.assign(new EventEmitter(), { id: 1 })
  runs.track(wc, 'a', { detached: false })
  runs.track(wc, 'b', { detached: false })
  runs.track(wc, 'c', { detached: false })
  runs.untrack(1, 'b') // b finished on its own
  assert.equal(runs.trackedCount(1), 2)
  wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  assert.deepEqual(stopped, ['a', 'c'], 'a finished run is stopped again, or a live one is missed')
  assert.equal(runs.trackedCount(1), 0)
})

/* ================= Z4-F4: setup task records ================= */

await check('Z4-F4: the setup manager caps finished task records; running ones stay', async () => {
  const { SetupManager, FINISHED_TASKS_KEPT } = await import('../src/main/domains/setup/internal/manager.ts')
  assert.equal(typeof FINISHED_TASKS_KEPT, 'number')
  const tmp = mkdtempSync(join(tmpdir(), 'purr-z4-mgr-'))
  try {
    let n = 0
    const mgr = new SetupManager({
      enginesDir: join(tmp, 'engines'),
      modelsDir: () => join(tmp, 'models'),
      getSettings: () => ({ endpoints: [], keepEnginesRunning: false }),
      setSettings: (x) => x,
      sendProgress: () => undefined,
      hardware: async () => ({}),
      probePort: async () => null,
      catalog: () => [],
      newTaskId: () => `t-${++n}`,
    })
    const running = mgr['newTask']('download')
    for (let i = 0; i < FINISHED_TASKS_KEPT + 30; i++) {
      const r = mgr['newTask']('download')
      r.logs.push(`log ${i}`)
      r.finished = true
    }
    mgr['newTask']('download') // the prune runs when a task is added
    assert.ok(mgr.taskCount() <= FINISHED_TASKS_KEPT + 2, `tasks kept: ${mgr.taskCount()}`)
    assert.ok(mgr['tasks'].has(running.taskId), 'a running task was dropped')
    // the newest finished task keeps its logs, the oldest are gone
    assert.deepEqual(mgr.getTaskLogs(`t-${FINISHED_TASKS_KEPT + 31}`), [`log ${FINISHED_TASKS_KEPT + 29}`])
    assert.deepEqual(mgr.getTaskLogs('t-2'), [])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

/* ================= Z4-F5: the last change before close ================= */

await check('Z4-F5: beforeunload flushes a pending persist; the quit waits for the store write', async () => {
  const p = src('src/renderer/src/shell/persist.ts')
  const bu = p.slice(p.indexOf("addEventListener('beforeunload'"))
  assert.ok(bu.length > 0 && /flushPersist\(\)/.test(bu.slice(0, 200)), 'no beforeunload flush of the pending persist')
  // the flush only runs while a change is pending: the debounce timer clears
  // its handle when it fires (a stale handle flushed the page's old state
  // over a newer store on every reload: verify-runtime's seeds were lost)
  // (after the run 55 merge the debounce fires zone 3's runSave, which clears it first)
  const sched = bodyOf(p, 'export function schedulePersist(): void {')
  assert.ok(/setTimeout\(runSave, 300\)/.test(sched), 'the debounce does not go through runSave')
  const runSave = bodyOf(p, 'function runSave(): void {')
  assert.ok(/^\{\s*persistTimer = null/.test(runSave), 'the debounce timer never clears its handle')
  // row 79: the sequence moved to lib/quitSequence.ts (index.ts wires it)
  const m = src('src/main/index.ts')
  assert.ok(/queuedWrites: \(\) => Promise\.all\(\[pendingStoreWrites\(\), pendingMemoryWrites\(\)\]\)/.test(m), 'queuedWrites does not cover the store write')
  assert.ok(/app\.on\('before-quit', \(ev\) => quitSequence\.onBeforeQuit\(ev\)\)/.test(m), 'before-quit is not wired to the sequence')
  assert.ok(/app\.on\('will-quit', \(ev\) => quitSequence\.onWillQuit\(ev\)\)/.test(m), 'will-quit is not wired to the sequence')
  const q = src('src/main/lib/quitSequence.ts')
  const quit = q.slice(q.indexOf('onBeforeQuit(ev) {'))
  assert.ok(/deps\.queuedWrites\(\)/.test(quit.slice(0, 900)), 'the quit does not wait for the queued store write')
  const willQuit = q.slice(q.indexOf('onWillQuit(ev) {'))
  assert.ok(/holdQuit\(\[settledWrites\(\)\], caps\.writesCapMs[,)]/.test(willQuit.slice(0, 1200)), 'the writes the closing windows flushed are not awaited')
  assert.ok(/async function settledWrites\(\): Promise<void> \{\s*await deps\.queuedWrites\(\)/.test(q), 'settledWrites does not wait for the queued writes')
  const store = src('src/main/domains/memory/internal/store.ts')
  assert.ok(/export function pendingStoreWrites\(\): Promise<void> \{\s*return settingsWriteChain\.then\(\(\) => writeChain\)/.test(store), 'pendingStoreWrites is not the write chain')
})

/* ================= Z4-F6: engines at quit ================= */

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

await check('Z4-F6: killAllNow SIGKILLs an engine that ignores SIGTERM; a polite one exits on SIGTERM (control)', async () => {
  const { EngineRunner } = await import('../src/main/domains/setup/internal/runner.ts')
  const script = (ignore) => `
    ${ignore ? "process.on('SIGTERM', () => {})" : ''}
    require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')
  `
  const startOne = async (runner, engine, ignore) => {
    const port = await freePort()
    return runner.start({
      engine,
      binary: process.execPath,
      args: ['-e', script(ignore)],
      env: { PORT: String(port) },
      port,
      readyUrl: `http://127.0.0.1:${port}/`,
      intervalMs: 20,
      timeoutMs: 8000,
    })
  }
  const stubborn = new EngineRunner()
  const polite = new EngineRunner()
  let a = null
  let b = null
  try {
    a = await startOne(stubborn, 'ollama', true)
    b = await startOne(polite, 'llamacpp', false)
    const t0 = Date.now()
    await stubborn.killAllNow(300)
    // give the exit event a moment to land
    for (let i = 0; i < 40 && a.child.exitCode === null && a.child.signalCode === null; i++) await sleep(25)
    assert.equal(a.child.signalCode, 'SIGKILL', `the SIGTERM-ignoring engine survived: ${a.child.exitCode}/${a.child.signalCode}`)
    assert.ok(Date.now() - t0 < 3000, 'the escalation took too long')
    await polite.killAllNow(3000)
    for (let i = 0; i < 40 && b.child.exitCode === null && b.child.signalCode === null; i++) await sleep(25)
    assert.equal(b.child.signalCode, 'SIGTERM', `the polite engine: ${b.child.exitCode}/${b.child.signalCode}`)
  } finally {
    for (const r of [a, b]) if (r && r.child.exitCode === null && r.child.signalCode === null) r.child.kill('SIGKILL')
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('AUDIT_ZONE4_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_AUDIT_ZONE4_TESTS_PASSED')
process.exit(0)
