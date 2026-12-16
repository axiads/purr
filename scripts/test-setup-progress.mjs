#!/usr/bin/env node
/**
 * Row 69 (setup-progress) unit gate: the engine output line parsers with the
 * real sample lines (the owner's photo of 2026-12-16 and the formats read in
 * the Strata source, see engineProgress.ts), the throttler merge (no lost
 * figure, no lost log line), the step display rules of the setup dialog
 * (determinate, indeterminate, done = full bar + final size or no byte
 * label, live feedback, stall levels) and the Ready line.
 * Pure functions only: no Electron, no network, no engine.
 * Run: node scripts/test-setup-progress.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try { return nextResolve(specifier + '.ts', context) } catch { /* the original error */ }
      }
      throw e
    }
  },
})

const { parseEngineLine, engineLineFields, cleanEngineLine } = await import('../src/main/domains/setup/internal/engineProgress.ts')
const { mergeProgress, ProgressThrottler } = await import('../src/main/domains/setup/internal/progressThrottler.ts')
const {
  applyProgress, newStepState, stepDisplay, fmtSize, speedOf, stallLevel, readyModelName,
  STALL_NOTICE_MS, STALL_ACTION_MS,
} = await import('../src/renderer/src/setupProgress.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL ${name} :: ${e?.message ?? e}`)
  }
}

const ELL = '…'
// the photo's log, verbatim (the '...' is one U+2026), as Strata prints it
// without a terminal: four spaces, then the text (cmd.py _printer)
const PHOTO = [
  `Downloading the engine for Inkling-2-Mini${ELL} 65%`,
  'Test-starting the engine for Inkling-2-Mini 0.1.83',
  `Getting Inkling-2-Mini SQ-10 ready (a download may be large; it continues where it stopped if interrupted)${ELL}`,
  'Getting your model ready',
  'Checking the engine for this PC',
  'Getting the model files: 0.0 of 11.1 GB',
  'Downloading the model files: 0.2 of 11.1 GB',
  'Downloading the model files: 1.2 of 11.1 GB',
  'Downloading the model files: 5.8 of 11.1 GB',
].map((l) => `    ${l}`)

/* ---------------- part 1: the parsers ---------------- */

await check('row 69: the photo\'s byte lines parse into decimal GB with their stage', () => {
  const p = parseEngineLine(PHOTO[8])
  assert.deepEqual(p, { kind: 'bytes', done: 5.8e9, total: 11.1e9, si: true, stage: 'Downloading the model files' })
  assert.deepEqual(parseEngineLine(PHOTO[5]), { kind: 'bytes', done: 0, total: 11.1e9, si: true, stage: 'Getting the model files' })
  assert.equal(parseEngineLine(PHOTO[6]).done, 0.2e9)
  assert.equal(parseEngineLine(PHOTO[7]).done, 1.2e9)
})

await check('row 69: the photo\'s engine download line is a percent with its stage (single ellipsis)', () => {
  assert.deepEqual(parseEngineLine(PHOTO[0]), { kind: 'percent', percent: 65, stage: 'Downloading the engine for Inkling-2-Mini' })
  // three dots instead of the ellipsis, and a terminal's \r redraw
  assert.equal(parseEngineLine('Downloading the engine for X... 40%').percent, 40)
  assert.equal(parseEngineLine('\r  Downloading the engine for X… 10%   \r  Downloading the engine for X… 20%   ').percent, 20)
})

await check('row 69: the photo\'s stage lines become stages without a figure (bar indeterminate)', () => {
  assert.deepEqual(parseEngineLine(PHOTO[1]), { kind: 'stage', stage: 'Test-starting the engine for Inkling-2-Mini 0.1.83' })
  assert.deepEqual(parseEngineLine(PHOTO[2]), { kind: 'stage', stage: 'Getting Inkling-2-Mini SQ-10 ready' })
  assert.deepEqual(parseEngineLine(PHOTO[3]), { kind: 'stage', stage: 'Getting your model ready' })
  assert.deepEqual(parseEngineLine(PHOTO[4]), { kind: 'stage', stage: 'Checking the engine for this PC' })
  assert.deepEqual(engineLineFields(PHOTO[4]), { stage: 'Checking the engine for this PC', indeterminate: true })
})

await check('row 69: the other Strata source formats (setup.py lines, drafter, warn marker)', () => {
  // progress_words.py PROGRESS_RE: `name: 1.20 / 5.04 GB (24%)`
  assert.deepEqual(parseEngineLine('  Strata engine:   0.20 / 0.90 GB (22%)   '), { kind: 'bytes', done: 0.2e9, total: 0.9e9, si: true, stage: 'Strata engine' })
  // runner.py download_text without a label
  assert.equal(parseEngineLine('    Downloading 30.0 of 66.4 GB').total, 66.4e9)
  // runner.py drafter: `<step> 0.12 of 0.34 GB`
  assert.equal(parseEngineLine('    Downloading the DFlash2 drafter 0.12 of 0.34 GB').done, 0.12e9)
  // a warning marker is not part of the text
  assert.equal(cleanEngineLine('[!] Downloading the model files: 1.0 of 2.0 GB'), 'Downloading the model files: 1.0 of 2.0 GB')
  // the download pace suffix (runner.py DownloadPace.finishing) does not hide the figure
  assert.equal(parseEngineLine('    Downloading the model files: 10.8 of 11.1 GB Finishing the last pieces (310 MB left, 0.4 MB/s).').done, 10.8e9)
})

await check('row 69: the parser is tolerant (decimal comma, units, both sides with units, percent only)', () => {
  assert.equal(parseEngineLine('Downloading the model files: 5,8 of 11,1 GB').done, 5.8e9)
  assert.deepEqual(parseEngineLine('model.gguf 512 MiB / 2 GiB'), { kind: 'bytes', done: 512 * 1024 ** 2, total: 2 * 1024 ** 3, si: false, stage: 'model.gguf' })
  assert.equal(parseEngineLine('300 MB of 1.5 GB').done, 300e6)
  assert.equal(parseEngineLine('fetched 700 KB / 1400 KB').total, 1400e3)
  assert.equal(parseEngineLine('model-00001-of-00002.safetensors:  45%|####5     | 2.24G/4.97G [00:30<00:37, 72.1MB/s]').total, Math.round(4.97 * 1024 ** 3))
  assert.deepEqual(parseEngineLine('loading 37,5 %'), { kind: 'percent', percent: 37.5, stage: 'loading' })
  // done is never above total; a percent above 100 is not a figure
  assert.equal(parseEngineLine('12 of 10 GB').done, 10e9)
  assert.equal(parseEngineLine('build 250% faster'), null)
})

await check('row 69: unknown output carries nothing (keeps what the step showed)', () => {
  for (const l of ['main: server is listening on http://127.0.0.1:8090', 'llama_model_loader: loaded meta data with 30 key-value pairs', '', '   ', 'Inkling-2-Mini SQ-10 is ready.', 'INFO 12-16 10:00:01 api_server.py:123 vLLM API server version 0.9']) {
    assert.equal(parseEngineLine(l), null, l)
    assert.deepEqual(engineLineFields(l), {}, l)
  }
})

/* ---------------- the throttler merge (part 2's cause) ---------------- */

await check('row 69: the throttler keeps the last byte figure across a phase change and joins log lines', async () => {
  const sent = []
  let now = 1000
  const t = new ProgressThrottler((p) => sent.push(p), { now: () => now })
  const base = { taskId: 't', kind: 'install-engine' }
  t.emit({ ...base, phase: 'download', bytesDone: 1300, bytesTotal: 12000 }) // phase change: sent
  now += 10
  t.emit({ ...base, phase: 'download', bytesDone: 12000, bytesTotal: 12000, logLine: 'a' }) // held
  now += 10
  t.emit({ ...base, phase: 'download', logLine: 'b' }) // held, merged
  now += 10
  t.emit({ ...base, phase: 'install', message: 'Installing' }) // phase change: the merged snapshot leaves
  assert.equal(sent.length, 2)
  assert.equal(sent[1].bytesDone, 12000, 'the final figure was lost')
  assert.equal(sent[1].logLine, 'a\nb', 'a log line was lost')
  assert.equal(sent[1].phase, 'install')
  t.dispose()
  // a stage without a figure drops the older figure; a figure drops the flag
  const m1 = mergeProgress({ ...base, phase: 'download', bytesDone: 5, bytesTotal: 10, bytesSi: true }, { ...base, phase: 'download', stage: 'Checking', indeterminate: true })
  assert.equal(m1.bytesDone, undefined)
  assert.equal(m1.indeterminate, true)
  const m2 = mergeProgress(m1, { ...base, phase: 'download', percent: 40 })
  assert.equal(m2.indeterminate, undefined)
  assert.equal(m2.percent, 40)
  const m3 = mergeProgress(m2, { ...base, phase: 'download', bytesDone: 1, bytesTotal: 2 })
  assert.equal(m3.percent, undefined)
})

/* ---------------- the step display: indeterminate, determinate, done ---------------- */

function run(events, startAt = 0) {
  const st = newStepState(startAt)
  for (const [t, p] of events) applyProgress(st, { taskId: 't', kind: 'download-model', ...p }, t)
  return st
}

await check('row 69: running without a figure is indeterminate (null), not a bar stuck at 0', () => {
  const st = run([[0, { phase: 'queued' }], [100, { phase: 'download', stage: 'Starting Strata', indeterminate: true }]])
  const d = stepDisplay(st, 2000)
  assert.equal(d.barPct, null)
  assert.match(d.stats, /^Starting Strata · 0:02 elapsed$/)
  // an unknown log line (no fields) keeps the bar where it was
  applyProgress(st, { taskId: 't', kind: 'download-model', phase: 'download', logLine: 'some engine log' }, 2100)
  assert.equal(stepDisplay(st, 2200).barPct, null)
})

await check('row 69: the photo run moves the bar and labels it in GB', () => {
  const events = [[0, { phase: 'queued' }]]
  let t = 1000
  for (const l of PHOTO) {
    events.push([t, { phase: 'download', logLine: l, ...engineLineFields(l) }])
    t += 3000
  }
  const st = run(events)
  const d = stepDisplay(st, t)
  assert.ok(Math.abs(d.barPct - (5.8 / 11.1) * 100) < 0.01, String(d.barPct))
  assert.match(d.stats, /^Downloading the model files · 5\.8 GB \/ 11\.1 GB · 52% · /)
  assert.match(d.stats, /MB\/s/)
  assert.match(d.stats, /left · \d+:\d\d elapsed$/)
  // the engine percent step before it showed 65 % on its own
  const early = run(events.slice(0, 2))
  assert.equal(stepDisplay(early, 1500).barPct, 65)
  assert.match(stepDisplay(early, 1500).stats, /^Downloading the engine for Inkling-2-Mini · 65% · /)
  // the stage lines after it reset the bar to indeterminate
  const mid = run(events.slice(0, 3))
  assert.equal(stepDisplay(mid, 5000).barPct, null)
})

await check('row 69: speed and time left appear only once the rate is stable', () => {
  const st = run([[0, { phase: 'download', bytesDone: 0, bytesTotal: 1000e6, bytesSi: true }]])
  assert.equal(speedOf(st), null)
  applyProgress(st, { taskId: 't', kind: 'download-model', phase: 'download', bytesDone: 30e6, bytesSi: true }, 3000)
  const s1 = speedOf(st)
  assert.ok(s1 && !s1.stable && Math.round(s1.bps) === 10e6)
  assert.doesNotMatch(stepDisplay(st, 3000).stats, /left/)
  assert.match(stepDisplay(st, 3000).stats, /10\.0 MB\/s/)
  applyProgress(st, { taskId: 't', kind: 'download-model', phase: 'download', bytesDone: 60e6, bytesSi: true }, 6000)
  assert.ok(speedOf(st).stable)
  assert.match(stepDisplay(st, 6000).stats, /1:34 left/)
})

await check('row 69 part 2: a finished step is a full bar and the final size, never 1.3 KiB / 12.0 KiB', () => {
  // the photo's 'Install Strata': the last figure that arrived was 1.3 KiB of 12.0 KiB
  const st = run([[0, { phase: 'download', bytesDone: 1331, bytesTotal: 12288 }], [100, { phase: 'done', message: 'strata 0.2.30 installed' }]])
  const d = stepDisplay(st, 200)
  assert.equal(d.barPct, 100)
  assert.equal(d.stats, '12.0 KiB · strata 0.2.30 installed')
  assert.doesNotMatch(d.stats, /1\.3 KiB/)
  // the decimal figure of an engine CLI stays decimal
  const s2 = run([[0, { phase: 'download', bytesDone: 5.8e9, bytesTotal: 11.1e9, bytesSi: true }], [10, { phase: 'done', message: 'Inkling-2-Mini SQ-10 (Strata pack) downloaded' }]])
  assert.equal(stepDisplay(s2, 20).stats, '11.1 GB · Inkling-2-Mini SQ-10 (Strata pack) downloaded')
  // a later stage without a figure (Connecting purr) keeps the final size
  const s2b = run([[0, { phase: 'download', bytesDone: 11.1e9, bytesTotal: 11.1e9, bytesSi: true }], [5, { phase: 'download', stage: 'Connecting purr', indeterminate: true }], [10, { phase: 'done', message: 'downloaded' }]])
  assert.equal(stepDisplay(s2b, 20).stats, '11.1 GB · downloaded')
  // the total was never known: a full bar and no byte label at all
  const s3 = run([[0, { phase: 'start', bytesDone: 5000 }], [10, { phase: 'done', message: 'Strata is running' }]])
  assert.equal(stepDisplay(s3, 20).barPct, 100)
  assert.equal(stepDisplay(s3, 20).stats, 'Strata is running')
  // a percent-only or indeterminate step also ends full
  const s4 = run([[0, { phase: 'start', stage: 'Loading', indeterminate: true }], [10, { phase: 'done' }]])
  assert.equal(stepDisplay(s4, 20).barPct, 100)
  assert.equal(stepDisplay(s4, 20).stats, '')
})

await check('row 69: an error keeps its message and the figure it reached', () => {
  const st = run([[0, { phase: 'download', bytesDone: 2e9, bytesTotal: 4e9, bytesSi: true }], [10, { phase: 'error', message: 'strata launch exited with code 1' }]])
  const d = stepDisplay(st, 20)
  assert.equal(d.barPct, 50)
  assert.equal(d.stats, 'strata launch exited with code 1 · 2.0 GB / 4.0 GB')
})

/* ---------------- part 5: stall levels ---------------- */

await check('row 69 part 5: a calm notice after 45 s of silence, actions after 5 min, reset by output', () => {
  const st = run([[0, { phase: 'start', stage: 'Loading the model into memory', indeterminate: true }]])
  assert.equal(stallLevel(st, STALL_NOTICE_MS - 1), 0)
  const d1 = stepDisplay(st, STALL_NOTICE_MS)
  assert.equal(d1.stall, 1)
  assert.equal(d1.stallText, 'Still working: no output for 45 s. Large models can take a few minutes to load.')
  const d2 = stepDisplay(st, STALL_ACTION_MS)
  assert.equal(d2.stall, 2)
  assert.match(d2.stallText, /No output or progress for 5 min\. The step may be stuck: retry it, cancel it, or look at the log\./)
  // a log line is activity
  applyProgress(st, { taskId: 't', kind: 'start-engine', phase: 'start', logLine: 'still loading' }, STALL_ACTION_MS)
  assert.equal(stallLevel(st, STALL_ACTION_MS + 1000), 0)
  // a repeated identical figure is not activity
  const s2 = run([[0, { phase: 'download', percent: 10 }], [30_000, { phase: 'download', percent: 10 }]])
  assert.equal(stallLevel(s2, STALL_NOTICE_MS), 1)
  // a finished step never stalls
  const s3 = run([[0, { phase: 'done' }]])
  assert.equal(stallLevel(s3, STALL_ACTION_MS * 2), 0)
})

/* ---------------- part 6: the Ready line, formats ---------------- */

await check('row 69 part 6: the Ready line drops the pack note; sizes format both ways', () => {
  assert.equal(readyModelName('Inkling-2-Mini SQ-10 (Strata pack)'), 'Inkling-2-Mini SQ-10')
  assert.equal(readyModelName('Qwen3 8B'), 'Qwen3 8B')
  assert.equal(fmtSize(11.1e9, true), '11.1 GB')
  assert.equal(fmtSize(12288, false), '12.0 KiB')
  assert.equal(fmtSize(512, true), '512 B')
})

/* ---------------- relaunch: the boot decision ---------------- */

const { bootDecision, statusFromStage, statusWords } = await import('../src/shared/engineBoot.ts')
const { normalizeSettings } = await import('../src/shared/settings.ts')

await check('row 69 relaunch: the boot decision (wizard only with nothing set up)', () => {
  const base = { probeOnline: false, onlineProviderIds: [], endpoints: [], managedEngine: null, setupCompleted: false, setupDismissed: false }
  // nothing saved, nothing finished: the wizard
  assert.deepEqual(bootDecision(base), { kind: 'wizard' })
  // the owner's case: setup finished with Strata, purr restarted, Strata stopped
  const strata = { ...base, endpoints: [{ id: 'purr:strata', label: 'purr Strata' }], managedEngine: { engine: 'strata', modelId: 'strata-inkling-2-mini-sq-10' }, setupCompleted: true }
  assert.deepEqual(bootDecision(strata), { kind: 'autostart', engine: 'strata', modelId: 'strata-inkling-2-mini-sq-10' })
  // ... also when another provider answered
  assert.equal(bootDecision({ ...strata, probeOnline: true, onlineProviderIds: ['auto-ollama'] }).kind, 'autostart')
  // the managed engine is answering (kept running): nothing to do
  assert.deepEqual(bootDecision({ ...strata, probeOnline: true, onlineProviderIds: ['purr:strata'] }), { kind: 'none' })
  // a remote / manual connection offline at boot: retried, never the wizard
  const remote = { ...base, endpoints: [{ id: 'manual:1', label: 'Office server' }] }
  assert.deepEqual(bootDecision(remote), { kind: 'remote-offline', name: 'Office server' })
  // a finished setup or Skip, nothing saved: never the wizard
  assert.deepEqual(bootDecision({ ...base, setupCompleted: true }), { kind: 'none' })
  assert.deepEqual(bootDecision({ ...base, setupDismissed: true }), { kind: 'none' })
  // something online and nothing managed: nothing to do
  assert.deepEqual(bootDecision({ ...base, probeOnline: true, onlineProviderIds: ['auto-ollama'] }), { kind: 'none' })
})

await check('row 69 relaunch: settings keep setupCompleted/managedEngine; an old file with a purr endpoint migrates silently', () => {
  const s1 = normalizeSettings({ setupCompleted: true, managedEngine: { engine: 'strata', modelId: 'm1' } })
  assert.equal(s1.setupCompleted, true)
  assert.deepEqual(s1.managedEngine, { engine: 'strata', modelId: 'm1' })
  const old = normalizeSettings({ endpoints: [{ id: 'purr:strata', kind: 'openai', baseUrl: 'http://127.0.0.1:8080', label: 'purr Strata', detected: 'manual', online: true }] })
  assert.equal(old.setupCompleted, true)
  assert.equal(normalizeSettings({}).setupCompleted, false)
  assert.equal(normalizeSettings({ managedEngine: { engine: 'nvidia' } }).managedEngine, null)
})

await check('row 69 server controls: the state words and the start stages', () => {
  assert.equal(statusWords('starting'), 'Starting…')
  assert.equal(statusWords('loading'), 'Loading model…')
  assert.equal(statusWords('failed'), 'Failed')
  assert.equal(statusFromStage('Starting the server', 'starting'), 'starting')
  assert.equal(statusFromStage('Loading the model into memory', 'starting'), 'loading')
  assert.equal(statusFromStage('Connecting purr', 'loading'), 'loading')
})

/* ---------------- server controls: the failure reasons ---------------- */

const { explainEngineFailure, failureText } = await import('../src/shared/engineFailure.ts')

await check('row 69 server controls: each engine failure gets its plain-words reason and action', () => {
  const cases = [
    ['strata could not be started (/x/strata): spawn /x/strata ENOENT', [], 'binary-missing'],
    ['strata is not installed; install it first (setup:install strata)', [], 'binary-missing'],
    ['llamacpp exited with code 1', ['error: Address already in use (os error 98)'], 'port-in-use'],
    ['llamacpp exited with code 1', ['main: couldn\'t bind HTTP server socket, hostname: 127.0.0.1, port: 8090'], 'port-in-use'],
    ['strata launch exited with code 1', ['CUDA error: out of memory'], 'gpu-memory'],
    ['basalt exited with code 1', ['ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9000 MiB on device 0: cudaMalloc failed: out of memory'], 'gpu-memory'],
    ['llamacpp exited with code 1', ["llama_model_load: error loading model: failed to load model '/m/x.gguf'"], 'model-missing'],
    ['The model x is not downloaded yet; download it first (setup:download x)', [], 'model-missing'],
    ['strata could not be started (/x/strata): spawn EACCES', [], 'permission'],
    ['strata launch exited with code 1', ['"strata" cannot be opened because the developer cannot be verified.'], 'permission'],
    ['strata launch exited with code 126', ['/opt/strata/bin/strata: Operation not permitted'], 'permission'],
    ['timed out waiting for http://127.0.0.1:8090/health', [], 'timeout'],
    ['vllm exited with code 3', ['some unknown last words'], 'exited'],
  ]
  for (const [msg, lines, code] of cases) {
    const f = explainEngineFailure(msg, lines)
    assert.equal(f?.code, code, `${msg} | ${lines.join(' ')} -> ${f?.code}`)
    assert.ok(failureText(f).length > 20)
    assert.doesNotMatch(failureText(f), /[\u2013\u2014]/)
  }
  assert.equal(explainEngineFailure('something odd', []), null)
})

await check('row 69 server controls: a fake engine that fails -> the failed event carries the reason, the log its output', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, chmodSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { SetupManager } = await import('../src/main/domains/setup/internal/manager.ts')
  const tmp = mkdtempSync(join(tmpdir(), 'purr-row69-'))
  try {
    const home = join(tmp, 'home')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    const strata = join(home, '.local', 'bin', 'strata')
    writeFileSync(strata, '#!/bin/sh\nexit 0\n')
    chmodSync(strata, 0o755)
    const fake = join(tmp, 'fake-engine.mjs')
    writeFileSync(fake, "console.log('fake engine starting'); console.error(process.env.FAKE_FAIL_LINE); process.exit(1)\n")
    const noExec = join(tmp, 'not-executable')
    writeFileSync(noExec, '#!/bin/sh\n')
    const runOne = async (cmd) => {
      const events = []
      const settings = { endpoints: [], defaultModel: null }
      const mgr = new SetupManager({
        enginesDir: join(tmp, 'engines'), modelsDir: () => join(tmp, 'models'),
        getSettings: () => settings, setSettings: (n) => Object.assign(settings, n),
        sendProgress: (p) => events.push(p),
        hardware: async () => ({ platform: 'linux', arch: 'x64', cpuModel: 'x', cpuCores: 4, totalRamMiB: 32768, gpus: [], modelsDir: join(tmp, 'models'), freeDiskMiB: 100000, notes: [] }),
        probePort: async () => null,
        probeStrataSignal: async () => false,
        homeDir: home, pathEnv: '',
        strataBaseUrl: 'http://127.0.0.1:9', strataPort: 9,
        catalog: () => [{ id: 'strata-x', engine: 'strata', label: 'X (Strata pack)', sizeBytes: 1, minVramMiB: 0, minRamMiB: 0, context: 1, source: { kind: 'strata', family: 'f', model: 'm' }, sourceUrl: 'x', checkedAt: '2026-12-16' }],
        buildCommand: () => cmd,
      })
      const { taskId } = mgr.start('strata', 'strata-x')
      for (let i = 0; i < 100; i++) {
        if (events.some((e) => e.taskId === taskId && (e.phase === 'error' || e.phase === 'done'))) break
        await new Promise((r) => setTimeout(r, 50))
      }
      await new Promise((r) => setTimeout(r, 300))
      return { err: events.find((e) => e.taskId === taskId && e.phase === 'error'), log: mgr.engineLog('strata') }
    }
    const node = process.execPath
    const expectations = [
      [{ binary: node, args: [fake], env: { FAKE_FAIL_LINE: 'error: Address already in use (os error 98)' } }, /port the engine needs is already used/],
      [{ binary: node, args: [fake], env: { FAKE_FAIL_LINE: 'CUDA error: out of memory' } }, /does not fit in the graphics memory/],
      [{ binary: node, args: [fake], env: { FAKE_FAIL_LINE: "error loading model: failed to load model '/m/x.gguf'" } }, /model file is missing/],
      [{ binary: node, args: [fake], env: { FAKE_FAIL_LINE: '"strata" cannot be opened because the developer cannot be verified.' } }, /Gatekeeper/],
      [{ binary: join(tmp, 'no-such-binary'), args: [], env: {} }, /engine program is missing/],
      [{ binary: noExec, args: [], env: {} }, /did not allow the engine program to run/],
    ]
    for (const [cmd, re] of expectations) {
      const { err, log } = await runOne(cmd)
      assert.ok(err, `no error event for ${cmd.env.FAKE_FAIL_LINE ?? cmd.binary}`)
      assert.match(err.reason ?? '', re, `${cmd.env.FAKE_FAIL_LINE ?? cmd.binary}: ${err.reason} (${err.message})`)
      if (cmd.binary === node) {
        assert.ok(log.some((l) => l.includes('fake engine starting')), 'the engine log lacks the output: ' + log.join(' | '))
        assert.ok(log.some((l) => l.includes(cmd.env.FAKE_FAIL_LINE)), 'the engine log lacks the failing line')
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

/* ---------------- macOS Ollama: the step waits for the user's install ---------------- */

await check('row 69 macOS Ollama: the install step offers ollama.com, waits, and goes on by itself once Ollama is installed', async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { SetupManager } = await import('../src/main/domains/setup/internal/manager.ts')
  const tmp = mkdtempSync(join(tmpdir(), 'purr-row69-mac-'))
  try {
    const binDir = join(tmp, 'bin')
    mkdirSync(binDir)
    const events = []
    const settings = { endpoints: [], defaultModel: null }
    const mgr = new SetupManager({
      enginesDir: join(tmp, 'engines'), modelsDir: () => join(tmp, 'models'),
      getSettings: () => settings, setSettings: (n) => Object.assign(settings, n),
      sendProgress: (p) => events.push(p),
      hardware: async () => ({ platform: 'darwin', arch: 'arm64', cpuModel: 'Apple M2', cpuCores: 8, totalRamMiB: 16384, unifiedMiB: 16384, gpus: [{ vendor: 'apple', name: 'Apple Silicon', vramMiB: 0 }], modelsDir: join(tmp, 'models'), freeDiskMiB: 100000, notes: [] }),
      probePort: async () => null,
      homeDir: join(tmp, 'home'), pathEnv: binDir,
      ollamaInstallPollMs: 50,
    })
    const { taskId } = mgr.install('ollama')
    let waiting = null
    for (let i = 0; i < 100 && !waiting; i++) {
      waiting = events.find((e) => e.taskId === taskId && e.openUrl)
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.ok(waiting, 'no waiting event: ' + JSON.stringify(events))
    assert.equal(waiting.openUrl, 'https://ollama.com/download')
    assert.equal(waiting.waitingForUser, true)
    assert.equal(waiting.phase, 'install')
    assert.ok(!events.some((e) => e.taskId === taskId && e.phase === 'error'), 'the step failed instead of waiting')
    // the user installs Ollama: the step notices and finishes by itself
    writeFileSync(join(binDir, 'ollama'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(binDir, 'ollama'), 0o755)
    let done = null
    for (let i = 0; i < 100 && !done; i++) {
      done = events.find((e) => e.taskId === taskId && e.phase === 'done')
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.ok(done, 'the step did not finish after the install')
    assert.match(done.message, /Ollama found at .*ollama$/)
    // Retry with Ollama already there (a new task): done at once, no waiting
    const again = mgr.install('ollama').taskId
    let done2 = null
    for (let i = 0; i < 100 && !done2; i++) {
      done2 = events.find((e) => e.taskId === again && e.phase === 'done')
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(done2 && !events.some((e) => e.taskId === again && e.openUrl), 'Retry did not detect the install')
    // a cancel while waiting ends the step as cancelled
    rmSync(join(binDir, 'ollama'))
    const third = mgr.install('ollama').taskId
    for (let i = 0; i < 100 && !events.some((e) => e.taskId === third && e.openUrl); i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(mgr.cancel(third), true)
    let cancelled = null
    for (let i = 0; i < 100 && !cancelled; i++) {
      cancelled = events.find((e) => e.taskId === third && e.phase === 'cancelled')
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(cancelled, 'the waiting step did not cancel')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

await check('row 69 macOS Ollama: a step waiting for the user never shows the stall notice', () => {
  const st = run([[0, { phase: 'install', stage: 'Waiting for Ollama', indeterminate: true, waitingForUser: true, openUrl: 'https://ollama.com/download' }]])
  assert.equal(stallLevel(st, STALL_ACTION_MS * 3), 0)
  assert.equal(stepDisplay(st, 1000).barPct, null)
})

/* ---------------- vLLM: Start needs a model ---------------- */

const { engineRowButtons, isHfRepoId, VLLM_START_HINT } = await import('../src/shared/engineRow.ts')

await check('row 69 vLLM: the bare Start is disabled with a plain-words hint; the field takes owner/name only', () => {
  const b = engineRowButtons({ id: 'vllm', installed: 'purr', version: '0.9.0', running: false, supported: true })
  const start = b.find((x) => x.act === 'start')
  assert.ok(start && start.disabled === true, JSON.stringify(b))
  assert.equal(start.title, VLLM_START_HINT)
  assert.match(VLLM_START_HINT, /Hugging Face model \(owner\/name\)/)
  for (const ok of ['Qwen/Qwen3-8B', 'meta-llama/Llama-3.1-8B-Instruct', 'a.b/c_d-e']) assert.equal(isHfRepoId(ok), true, ok)
  for (const bad of ['', 'Qwen3-8B', 'a/b/c', '../x', 'a/..', 'a b/c', 'https://huggingface.co/Qwen/Qwen3-8B']) assert.equal(isHfRepoId(bad), false, bad)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_SETUP_PROGRESS_TESTS_PASSED')
