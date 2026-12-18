#!/usr/bin/env node
/** Repeatable, local-only stress measurements. No real profile or model is used.
 * Run npm run bench:performance -- --output performance-results/baseline.json
 * --backend-only skips Electron; --samples N controls repetitions (default 3).
 * Durations are observations, not portable CI pass/fail thresholds.
 */
import assert from 'node:assert/strict'
import { connectCdpPage } from './cdp-client.mjs'
import { registerHooks } from 'node:module'
import { promises as fs } from 'node:fs'
import { cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { textPdf, docxFromParagraphs, xlsxFromSheets } from './make-fixtures.mjs'
import { appEnv, createPrivateHome, removePrivateHome, createProcessTracker, pickFreePort } from './runtime-harness.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const samples = Number(option('--samples', '3'))
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 20, '--samples must be 1..20')
assert.ok(!(args.includes('--backend-only') && args.includes('--renderer-only')), 'Choose one of --backend-only and --renderer-only')
const output = resolve(option('--output', join(root, 'performance-results/latest.json')))
const home = createPrivateHome('purr-performance-')
const tracker = createProcessTracker()
process.once('exit', () => tracker.stopAllSync())
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    tracker.stopAllSync()
    removePrivateHome(home)
    process.exit(code)
  })
}
const stub = 'data:text/javascript;base64,' + Buffer.from(`export const dialog = {}; export const BrowserWindow = {};`).toString('base64')
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'electron') return { url: stub, shortCircuit: true }
  try { return next(specifier, context) } catch (error) {
    if (specifier.startsWith('.') && !/\.(ts|mjs|js|json)$/.test(specifier)) return next(specifier + '.ts', context)
    throw error
  }
} })
const { parseCsv, detectCsvSeparator } = await import('../src/main/domains/documents/internal/parsers/csv.ts')
const { buildDocDigest } = await import('../src/main/domains/documents/internal/parsers/digest.ts')
const { parseDocumentFile } = await import('../src/main/domains/documents/internal/files.ts')
const { walkTree, matchesGlob, RegexFileSearcher } = await import('../src/main/domains/documents/internal/codeTools.ts')

const round = (n) => Math.round(n * 100) / 100
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const results = []
async function measure(name, task, fixture = {}) {
  const runs = []
  for (let i = 0; i < samples; i++) {
    // Include a tick after completion so a synchronous stall is observable.
    let last = performance.now()
    let maxDelayMs = 0
    const timer = setInterval(() => {
      const now = performance.now()
      maxDelayMs = Math.max(maxDelayMs, now - last - 1)
      last = now
    }, 1)
    await delay(2)
    const begin = performance.now()
    try {
      await task(i)
      const durationMs = performance.now() - begin
      await delay(2)
      runs.push({ durationMs: round(durationMs), eventLoopMaxDelayMs: round(Math.max(0, maxDelayMs)) })
    } finally { clearInterval(timer) }
  }
  const result = { name, fixture, medianMs: median(runs.map((r) => r.durationMs)), maxEventLoopDelayMs: Math.max(...runs.map((r) => r.eventLoopMaxDelayMs)), runs }
  results.push(result)
  console.log(`${name}: ${result.medianMs} ms median; ${result.maxEventLoopDelayMs} ms max event-loop delay`)
}

async function backend() {
  const csv = 'id;description;amount\r\n' + Array.from({ length: 30000 }, (_, i) => `${i};"Synthetic report row ${i}; quoted field";123.45\r\n`).join('')
  const lines = '  Synthetic heading\n\n' + 'A short document paragraph.\n'.repeat(250000)
  await measure('document.detect-csv-separator', () => assert.equal(detectCsvSeparator(csv), ';'), { bytes: Buffer.byteLength(csv), rows: 30001 })
  await measure('document.parse-csv', () => assert.equal(parseCsv(csv).length, 30001), { bytes: Buffer.byteLength(csv), rows: 30001 })
  await measure('document.digest', () => assert.ok(buildDocDigest(lines).startsWith('Synthetic heading')), { bytes: Buffer.byteLength(lines), lines: 250002 })

  const docx = docxFromParagraphs(Array.from({ length: 30000 }, (_, i) => `Paragraph ${i}: ` + 'Synthetic document content. '.repeat(5)))
  const pdf = textPdf(Array.from({ length: 500 }, (_, i) => [`Page ${i + 1}`, ...Array.from({ length: 25 }, (_, j) => `Synthetic PDF paragraph ${j}`)]))
  const xlsx = xlsxFromSheets([{ name: 'Report', rows: Array.from({ length: 10000 }, (_, i) => [`Row ${i}`, i, 'Synthetic cell']) }])
  for (const [ext, bytes, expected] of [['docx', docx, 'Paragraph 29999'], ['pdf', pdf, 'Page 500'], ['xlsx', xlsx, 'Row 9999']]) {
    const paths = []
    for (let i = 0; i < samples; i++) {
      const path = join(home, `document-${i}.${ext}`)
      await fs.writeFile(path, bytes)
      paths.push(path)
    }
    await measure(`document.parse-${ext}-cold`, async (i) => assert.ok((await parseDocumentFile(paths[i])).text.includes(expected)), { compressedBytes: bytes.length })
    await measure(`document.parse-${ext}-cached`, async () => assert.ok((await parseDocumentFile(paths[0])).text.includes(expected)), { compressedBytes: bytes.length })
  }

  const project = join(home, 'large-project')
  for (let d = 0; d < 40; d++) {
    const dir = join(project, `module-${String(d).padStart(2, '0')}`)
    await fs.mkdir(dir, { recursive: true })
    await Promise.all(Array.from({ length: 100 }, (_, i) => fs.writeFile(join(dir, `file-${i}.${i % 20 === 0 ? 'ts' : 'md'}`), `export const value = ${i};\n// synthetic search target\n`)))
  }
  await fs.mkdir(join(project, 'node_modules'), { recursive: true })
  await fs.writeFile(join(project, 'node_modules', 'excluded.ts'), 'never-search-this')
  const opts = { fileFilter: 'code', sniffFiles: false, maxEntries: 10000 }
  await measure('project.walk-4000-files', async () => {
    const tree = await walkTree(project, opts)
    assert.equal(tree.entries.filter((e) => e.kind === 'file').length, 4000)
  }, { files: 4000, directories: 40 })
  await measure('project.glob-ts', async () => {
    const tree = await walkTree(project, { ...opts, includeSizes: false })
    const selected = tree.entries.filter((e) => e.kind === 'file' && matchesGlob(e.rel.split('/').pop(), e.rel, '*.ts'))
    assert.equal(selected.length, 200)
  }, { files: 4000, matchingFiles: 200 })
  await measure('project.regex-200-files', async () => {
    const tree = await walkTree(project, { ...opts, includeSizes: false })
    const searcher = new RegexFileSearcher('synthetic.*target')
    let hits = 0
    try {
      for (const file of tree.entries.filter((e) => e.kind === 'file' && e.rel.endsWith('.ts'))) {
        const result = await searcher.search(join(project, file.rel))
        assert.equal(result.kind, 'hits')
        hits += result.hits.length
      }
    } finally { searcher.close() }
    assert.equal(hits, 200)
  }, { scannedFiles: 200 })
}


async function renderer() {
  const profile = join(home, 'renderer-profile')
  await fs.mkdir(profile, { recursive: true })
  const markdown = '## Synthetic response\n\nA **formatted** paragraph with `inline code`.\n\n```ts\nexport const answer = 42\n```\n\n| Field | Value |\n| --- | --- |\n| answer | 42 |\n'
  const session = (id, messages) => ({ id, title: id, created: 1700000000000, files: [], workFolder: null, messages })
  const state = { version: 3, currentId: 'small', sessions: [session('small', [{ role: 'user', kind: 'text', text: 'Ready' }]), session('long', Array.from({ length: 600 }, (_, i) => ({ role: i % 2 ? 'agent' : 'user', kind: 'text', text: i % 2 ? markdown.repeat(3) : `Synthetic request ${i}` })))], settings: { computerAccess: false, setupDismissed: true, setupCompleted: true, memoryAuto: false, checkUpdates: false, endpoints: [] }, projects: [] }
  await fs.writeFile(join(profile, 'purr-data.json'), JSON.stringify(state))
  const port = await pickFreePort()
  const env = appEnv(home)
  env.DISPLAY ||= ':0'
  env.PURR_TEST_NO_AUTO_PROBE = '1'
  const start = performance.now()
  const electronPath = join(root, 'node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron')
  const child = tracker.spawnTracked(electronPath, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-sandbox'], { cwd: root, env, tag: 'performance-app' })
  const cdp = await connectCdpPage(port, child)
  try {
    while (!(await cdp.evaluate('!!document.querySelector(\'[data-session-id="long"]\') && !!window.purr'))) {
      if (performance.now() - start > 20000) throw new Error('Renderer boot timed out')
      await delay(25)
    }
    const spawnToReadyMs = round(performance.now() - start)
    await cdp.call('Performance.enable')
    const baseline = await cdp.call('Performance.getMetrics')
    const heapMiB = (data) => round(data.metrics.find((m) => m.name === 'JSHeapUsedSize').value / 1024 / 1024)
    const switches = []
    for (let i = 0; i < samples; i++) {
      await cdp.evaluate(`document.querySelector('[data-session-id="small"]').click()`)
      const result = await cdp.evaluate(`(async () => {
        const started = performance.now()
        let tickDelayMs = 0
        const tick = new Promise((done) => setTimeout(() => { tickDelayMs = performance.now() - started; done() }, 0))
        document.querySelector('[data-session-id="long"]').click()
        // Hidden windows can throttle animation frames to seconds. Measure
        // handler + forced layout and the next timer, not unseen paint latency.
        const scrollHeight = document.querySelector('#messages').scrollHeight
        const domAndLayoutMs = performance.now() - started
        await tick
        return { durationMs: performance.now() - started, domAndLayoutMs, tickDelayMs, scrollHeight, messages: document.querySelectorAll('#messages > .msg').length, domNodes: document.querySelectorAll('*').length }
      })()`)
      assert.ok(result.messages > 0 && result.messages <= 40, 'only the latest batch is initially rendered')
      assert.equal(await cdp.evaluate("[...document.querySelectorAll('#messages > [data-msg-index]')].at(-1)?.dataset.msgIndex"), '599')
      switches.push({ ...result, durationMs: round(result.durationMs), domAndLayoutMs: round(result.domAndLayoutMs), tickDelayMs: round(result.tickDelayMs) })
    }
    const saved = await cdp.evaluate('window.purr.store.get()')
    assert.equal(saved.sessions.find((session) => session.id === 'long').messages.length, 600, 'all messages remain persisted')
    const memory = await cdp.call('Performance.getMetrics')
    let mainProcessRssMiB = null
    if (platform() === 'linux') {
      const status = await fs.readFile(`/proc/${child.pid}/status`, 'utf8')
      mainProcessRssMiB = round(Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) / 1024)
    }
    const result = { name: 'renderer.long-conversation', fixture: { messages: 600, formattedResponses: 300, initialBatchLimit: 40 }, spawnToReadyMs, medianSwitchMs: median(switches.map((r) => r.domAndLayoutMs)), maxTimerDelayMs: Math.max(...switches.map((r) => r.tickDelayMs)), initialJsHeapMiB: heapMiB(baseline), finalJsHeapMiB: heapMiB(memory), mainProcessRssMiB, runs: switches }
    results.push(result)
    console.log(`renderer.long-conversation: ${result.medianSwitchMs} ms median switch; ${spawnToReadyMs} ms spawn to ready`)
  } finally { cdp.close() }
}

try {
  if (!args.includes('--renderer-only')) await backend()
  if (!args.includes('--backend-only')) await renderer()
  const report = { schemaVersion: 1, measuredAt: new Date().toISOString(), environment: { os: `${platform()} ${release()}`, cpu: cpus()[0]?.model, logicalCpus: cpus().length, ramGiB: round(totalmem() / 1024 ** 3), node: process.version, samples }, methodology: 'Synthetic local fixtures; OS disk cache is not cleared. Cold parses use a different file for each sample; cached parses reuse a parsed file. Event-loop delay uses a 1 ms interval and includes scheduler noise. Renderer timing uses a hidden Electron window: synchronous session switch and forced layout, plus next-timer delay; it does not measure paint or visible presentation latency. Memory is a snapshot, not an idle or whole-app total. No model or real user profile is used.', results }
  await fs.mkdir(dirname(output), { recursive: true })
  await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n')
  console.log(`Report: ${output}`)
} finally {
  await tracker.stopTracked()
  removePrivateHome(home)
}
