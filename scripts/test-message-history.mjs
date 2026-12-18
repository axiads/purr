#!/usr/bin/env node
/** Real Electron interaction coverage for incremental conversation history.
 * Uses a private profile and one local scripted provider; no real user data.
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { connectCdpPage } from './cdp-client.mjs'
import { appEnv, createPrivateHome, removePrivateHome, createProcessTracker, pickFreePort } from './runtime-harness.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const home = createPrivateHome('purr-message-history-')
const tracker = createProcessTracker()
process.once('exit', () => { tracker.stopAllSync(); removePrivateHome(home) })
let cdp
let passed = 0
const check = async (name, task) => { await task(); passed++; console.log(`PASS ${name}`) }
const evalJs = (code) => cdp.evaluate(code)
async function until(expression, label, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (await evalJs(expression)) return; await delay(25) }
  throw new Error(`Timed out: ${label}`)
}
const provider = createServer(async (req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'history-model' }] }))
    return
  }
  if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return }
  for await (const _ of req) { /* drain the local request */ }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const answer = JSON.stringify({ answer: 'History streaming finished. ' + 'Verified response. '.repeat(60) })
  for (let i = 0; i < answer.length && !res.destroyed; i += 30) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 30) } }] })}\n\n`)
    await delay(25)
  }
  if (!res.destroyed) res.end('data: [DONE]\n\n')
})

try {
  await new Promise((ok, fail) => { provider.once('error', fail); provider.listen(0, '127.0.0.1', ok) })
  const profile = join(home, 'profile')
  await fs.mkdir(profile, { recursive: true })
  const session = (id, messages) => ({ id, title: id, created: 1700000000000, files: [], workFolder: null, messages })
  const messages = Array.from({ length: 600 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'agent' : 'user', kind: 'text', text: i % 2 ? `## Answer ${i}\n\n**Formatted** answer.\n\n\`\`\`ts\nexport const value = ${i}\n\`\`\`` : `Request ${i}` }))
  messages[599].text = '```artifact html History preview\n<!doctype html><html><body><p>Preview remains attached</p></body></html>\n```'
  const long = { ...session('long', messages), summary: { text: 'Earlier session summary', coveredCount: 480, createdAt: 1700000000000 } }
  await fs.writeFile(join(profile, 'purr-data.json'), JSON.stringify({ version: 3, currentId: 'long', selectedProvider: 'history-provider', selectedModel: 'history-model', sessions: [long, session('small', [{ role: 'user', kind: 'text', text: 'Small session' }])], settings: { computerAccess: false, setupDismissed: true, setupCompleted: true, memoryAuto: false, checkUpdates: false, endpoints: [{ id: 'history-provider', kind: 'openai', label: 'History test', baseUrl: `http://127.0.0.1:${provider.address().port}`, detected: 'manual' }] }, projects: [] }))
  const port = await pickFreePort()
  const env = appEnv(home)
  env.DISPLAY ||= ':0'
  env.PURR_TEST_NO_AUTO_PROBE = '1'
  const binary = join(root, 'node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron')
  const child = tracker.spawnTracked(binary, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-sandbox'], { cwd: root, env })
  cdp = await connectCdpPage(port, child)
  await until("document.querySelector('#messages > [data-msg-index=\"599\"]') && window.purr", 'boot')

  await check('initial rendering is bounded and keeps all 600 stored messages', async () => {
    const visible = await evalJs("[...document.querySelectorAll('#messages > [data-msg-index]')].map((e) => Number(e.dataset.msgIndex))")
    assert.deepEqual(visible, Array.from({ length: 40 }, (_, i) => i + 560))
    assert.equal((await evalJs('window.purr.store.get()')).sessions.find((s) => s.id === 'long').messages.length, 600)
    assert.ok(await evalJs("document.querySelector('#messages').scrollHeight - document.querySelector('#messages').scrollTop - document.querySelector('#messages').clientHeight < 3"))
  })
  await check('a summary for earlier history stays visible before the loaded batch', async () => {
    assert.ok(await evalJs("document.querySelector('#convSummaryMarker').compareDocumentPosition(document.querySelector('[data-msg-index=\"560\"]')) & Node.DOCUMENT_POSITION_FOLLOWING"))
    assert.equal(await evalJs("document.querySelectorAll('#convSummaryMarker').length"), 1)
  })
  await until("document.querySelector('#messages iframe')", 'artifact preview')
  await evalJs("window.__historyFrame = document.querySelector('#messages iframe')")
  await check('prepending keeps the preview iframe and restores the reading position', async () => {
    const result = await evalJs(`(() => {
      const box = document.querySelector('#messages')
      box.scrollTop = 90
      const first = document.querySelector('[data-msg-index="560"]')
      const top = first.getBoundingClientRect().top
      document.querySelector('[data-role="history-older"]').click()
      return { drift: first.getBoundingClientRect().top - top, sameFrame: window.__historyFrame === document.querySelector('#messages iframe'), connected: window.__historyFrame.isConnected, count: box.querySelectorAll('[data-msg-index]').length }
    })()`)
    assert.ok(Math.abs(result.drift) < 2, JSON.stringify(result))
    assert.equal(result.count, 80)
    assert.ok(result.sameFrame && result.connected)
  })
  await check('scrolling to the top loads an older batch without duplicates', async () => {
    const count = await evalJs("document.querySelectorAll('#messages > [data-msg-index]').length")
    await evalJs("document.querySelector('#messages').scrollTop = 0; document.querySelector('#messages').dispatchEvent(new Event('scroll'))")
    await until(`document.querySelectorAll('#messages > [data-msg-index]').length > ${count}`, 'scroll load')
    const indices = await evalJs("[...document.querySelectorAll('#messages > [data-msg-index]')].map((e) => Number(e.dataset.msgIndex))")
    assert.equal(new Set(indices).size, indices.length)
    assert.equal(indices.at(-1), 599)
  })
  await check('loading all history preserves ordering, summary position and keyboard focus', async () => {
    const result = await evalJs(`(() => {
      document.querySelector('[data-role="history-older"]').focus()
      while (document.querySelector('[data-role="history-older"]')) document.querySelector('[data-role="history-older"]').click()
      const marker = document.querySelector('#convSummaryMarker')
      return { indices: [...document.querySelectorAll('#messages > [data-msg-index]')].map((e) => Number(e.dataset.msgIndex)), previous: marker.previousElementSibling.dataset.msgIndex, next: marker.nextElementSibling.dataset.msgIndex, focused: !!document.activeElement?.dataset.msgIndex, sameFrame: window.__historyFrame === document.querySelector('#messages iframe') }
    })()`)
    assert.deepEqual(result.indices, Array.from({ length: 600 }, (_, i) => i))
    assert.equal(result.previous, '479')
    assert.equal(result.next, '480')
    assert.ok(result.focused && result.sameFrame, JSON.stringify(result))
  })
  await check('clearing a summary preserves the expanded history and scroll anchor', async () => {
    const result = await evalJs(`(() => {
      const box = document.querySelector('#messages')
      box.scrollTop = 300
      const old = [...box.querySelectorAll('[data-msg-index]')].find((e) => e.getBoundingClientRect().bottom > box.getBoundingClientRect().top)
      const index = old.dataset.msgIndex, top = old.getBoundingClientRect().top
      document.querySelector('#convSummaryMarker button').click()
      return { drift: box.querySelector('[data-msg-index="' + index + '"]').getBoundingClientRect().top - top, count: box.querySelectorAll('[data-msg-index]').length, marker: !!document.querySelector('#convSummaryMarker') }
    })()`)
    assert.ok(Math.abs(result.drift) < 2, JSON.stringify(result))
    assert.equal(result.count, 600)
    assert.equal(result.marker, false)
  })
  await check('a session switch cancels queued older-history work', async () => {
    await evalJs(`document.querySelector('[data-session-id="small"]').click(); document.querySelector('[data-session-id="long"]').click(); document.querySelector('#messages').scrollTop = 0; document.querySelector('#messages').dispatchEvent(new Event('scroll')); document.querySelector('[data-session-id="small"]').click()`)
    await delay(50)
    assert.equal(await evalJs("document.querySelectorAll('#messages > [data-msg-index]').length"), 1)
    assert.equal(await evalJs("document.querySelector('[data-role=\"history-older\"]') === null"), true)
    await evalJs("document.querySelector('[data-session-id=\"long\"]').click()")
    assert.equal(await evalJs("document.querySelectorAll('#messages > [data-msg-index]').length"), 40)
  })
  await check('a new agent run updates the latest card while older history is prepended', async () => {
    await evalJs(`document.querySelector('#composerInput').value = 'Test history streaming'; document.querySelector('#composerInput').dispatchEvent(new Event('input', { bubbles: true }))`)
    await until("!document.querySelector('#btnSend').disabled", 'local model ready')
    await evalJs("document.querySelector('#btnSend').click()")
    await until("document.querySelector('#messages .run-card[data-status=\"running\"]')", 'run start')
    await evalJs("document.querySelector('[data-role=\"history-older\"]').click()")
    await until("[...document.querySelectorAll('#messages .run-card')].some((e) => e.dataset.status !== 'running' && e.textContent.includes('History streaming finished.'))", 'streamed run completes')
    const persisted = await evalJs('window.purr.store.get()')
    const stored = persisted.sessions.find((s) => s.id === 'long')
    assert.ok(stored.messages.length >= 602)
    assert.ok(await evalJs("document.querySelectorAll('#messages > [data-msg-index]').length < 100"))
  })
  await check('a running reply stays isolated while switching away and back', async () => {
    await evalJs(`document.querySelector('#composerInput').value = 'Test stopping a reply'; document.querySelector('#composerInput').dispatchEvent(new Event('input', { bubbles: true }))`)
    await until("!document.querySelector('#btnSend').disabled", 'second run ready')
    await evalJs("document.querySelector('#btnSend').click()")
    await until("window.purr.store.get().then((state) => { const last = state.sessions.find((session) => session.id === 'long').messages.at(-1); return last?.agentRunId && last.status === 'running' })", 'second run registered and persisted')
    await evalJs("document.querySelector('[data-session-id=\"small\"]').click()")
    await delay(50)
    assert.equal(await evalJs("document.querySelectorAll('#messages > [data-msg-index]').length"), 1)
    assert.equal(await evalJs("document.querySelector('#messages .run-card')"), null)
    await evalJs("document.querySelector('[data-session-id=\"long\"]').click()")
    assert.equal(await evalJs("document.querySelectorAll('#messages > [data-msg-index]').length"), 40)
    assert.equal(await evalJs("[...document.querySelectorAll('#messages .run-card')].at(-1).dataset.status"), 'running')
  })
  await check('Stop works while reading older messages without collapsing the history', async () => {
    await evalJs("document.querySelector('[data-role=\"history-older\"]').click(); document.querySelector('#messages').scrollTop = 300")
    const count = await evalJs("document.querySelectorAll('#messages > [data-msg-index]').length")
    await evalJs("document.querySelector('#btnStopRun').click()")
    await until("[...document.querySelectorAll('#messages .run-card')].at(-1)?.dataset.status === 'stopped'", 'run stops')
    assert.equal(await evalJs("document.querySelectorAll('#messages > [data-msg-index]').length"), count)
    assert.ok(await evalJs("document.querySelector('#messages').scrollTop < 500"))
  })
  console.log(`ALL_MESSAGE_HISTORY_TESTS_PASSED (${passed})`)
} finally {
  cdp?.close()
  await tracker.stopTracked()
  provider.closeAllConnections()
  await new Promise((ok) => provider.close(ok))
  removePrivateHome(home)
}
