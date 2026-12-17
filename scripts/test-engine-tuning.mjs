#!/usr/bin/env node
/**
 * Unit tests for row 70 (engine-auto-tuning):
 * - hardware -> settings tables per engine (small/mid/large VRAM, CPU-only,
 *   Apple silicon unified memory) for llama.cpp, Ollama, Strata and Basalt;
 * - the argv/env builders checked against the engines' OWN documented flags
 *   (llama.cpp tools/server/README.md, Ollama docs.ollama.com/faq.md, Strata
 *   TERMINAL_LAUNCH.md, Basalt docs/configuration), with a positive control
 *   for every allow-list;
 * - the warm-up speed parsing (documented response shapes only);
 * - fake engine CLIs (local node scripts) that record their argv/env, the
 *   OOM fallback path (retry once with safe defaults) and the no-retry
 *   boundary;
 * - the tuning preview, the per-engine+model persistence (tuning.json) and
 *   the IPC payload parsers.
 *
 * Nothing here touches the real network, real engines or the ports
 * 11434/1234/8080/8091: probePort is always injected (null), every port is
 * an ephemeral free port (listen(0)), the fake engines bind those ephemeral
 * ports on 127.0.0.1. The owner's real purr profile is never touched: the
 * engines/models dirs are mkdtemp directories. The shebang-spawn checks are
 * skipped on win32 (no shebang support there). Pattern of
 * scripts/test-setup.mjs: resolve hook for extensionless relative .ts
 * specifiers, dynamic imports, a check() helper, and a positive control
 * wherever an empty pass would be possible. Zero external dependencies.
 * Run: node scripts/test-engine-tuning.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = fileURLToPath(new URL('.', import.meta.url))

// hook-ul trebuie inregistrat INAINTE de orice import .ts (importurile statice
// sunt ridicate, deci modulele testate se importa dinamic, mai jos)
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* lasa eroarea originala sa propagate */
        }
      }
      throw e
    }
  },
})

const tuningMod = await import('../src/main/domains/setup/internal/tuning.ts')
const {
  tuneContext, tuneLlamaCpp, tuneOllama, tuneStrata, tuneBasalt,
  basaltKvFor, normalizeTuningOverrides,
  tuningPreviewFor, tuningSummaryLine, formatContext, CONTEXT_STEPS,
} = tuningMod
const {
  ollamaServeCommand, llamacppServerCommand, strataLaunchCommand, buildBasaltConfig,
} = await import('../src/main/domains/setup/internal/engineCommands.ts')
const { loadTuningStore, saveTuningOverrides, tuningStorePath } = await import('../src/main/domains/setup/internal/tuningStore.ts')
const { warmUpSpeed } = await import('../src/main/domains/setup/internal/warmup.ts')
const { parseTuningPayload, parseTuningSetPayload } = await import('../src/main/domains/setup/internal/managerPayloads.ts')
const { SetupManager } = await import('../src/main/domains/setup/internal/manager.ts')
const { ENGINE_IDS } = await import('../src/main/domains/setup/internal/engines.ts')

let passed = 0
let failed = 0
let skipped = 0
const tempRoot = mkdtempSync(join(tmpdir(), 'purr-test-engine-tuning-'))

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

/** un check care lanseaza un binar fake cu shebang: doar pe POSIX (win32 nu
 *  are support de shebang; gate-ul ruleaza si pe CI Linux) */
async function spawnCheck(name, fn) {
  if (process.platform === 'win32') {
    skipped++
    console.log(`SKIP  ${name} (shebang spawn needs a POSIX shell)`)
    return
  }
  await check(name, fn)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** un port liber real (listen pe 0, apoi eliberat); niciodata 11434/1234/8080/8091 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function readRecords(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}

async function waitForPhase(progress, taskId, phase, timeoutMs = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const hit = progress.events.find((e) => e.taskId === taskId && e.phase === phase)
    if (hit) return hit
    await sleep(25)
  }
  const seen = progress.events.filter((e) => e.taskId === taskId).map((e) => e.phase).join(',')
  throw new Error(`no '${phase}' phase for ${taskId} within ${timeoutMs}ms (saw: ${seen})`)
}

/* ================= hardware fixtures (partea 4: tables) ================= */

function hw(overrides = {}) {
  return {
    platform: 'linux',
    arch: 'x64',
    cpuModel: 'Test CPU',
    cpuCores: 8,
    totalRamMiB: 16384,
    gpus: [],
    glibc: '2.35',
    modelsDir: '/tmp/purr-test-models',
    freeDiskMiB: 100000,
    notes: [],
    ...overrides,
  }
}
const gpu = (name, vramMiB) => hw({ gpus: [{ vendor: 'nvidia', name, vramMiB }] })
const SMALL_GPU = gpu('Test GPU 6 GB', 6144)
const MID_GPU = gpu('Test GPU 12 GB', 12288)
const LARGE_GPU = gpu('RTX 5090', 32768)
const CPU_ONLY = hw({})
// Apple silicon: unified memory (hardwareBudget da fit 'unified')
const APPLE = hw({ platform: 'darwin', arch: 'arm64', totalRamMiB: 65536, unifiedMiB: 65536 })

/* ================= catalog fixtures ================= */

function catModel(overrides) {
  return {
    id: 'fx-model',
    engine: 'llamacpp',
    label: 'Fx Model',
    sizeBytes: 100,
    minVramMiB: 0,
    minRamMiB: 0,
    context: 8192,
    source: { kind: 'hf', repo: 'fx/repo', file: 'm.gguf', sha256: 'e'.repeat(64) },
    sourceUrl: 'https://example.invalid/fx',
    checkedAt: '2026-12-16',
    ...overrides,
  }
}
// un model de 8B (Q4): 5717 MiB VRAM / 6144 MiB RAM, context 8192
const LLAMA_MODEL = catModel({ id: 'fx-gguf-8b', minVramMiB: 5717, minRamMiB: 6144 })
// un model care NU incpe intr-o placa de 32 GB (ca la un 70B complet)
const BIG_LLAMA = catModel({ id: 'fx-gguf-70b', minVramMiB: 40000, minRamMiB: 45000 })
// un model care isi declară suportul de speculatie (supportsSpec, row 70)
const SPEC_MODEL = catModel({ id: 'fx-gguf-spec', minVramMiB: 2048, minRamMiB: 2048, context: 4096, supportsSpec: true })
const OLLAMA_MODEL = catModel({ id: 'fx-ollama', engine: 'ollama', minVramMiB: 4096, minRamMiB: 4096, context: 2048 })
// ids de catalog basalt reale (catalog.json): familiile se recunosc din prefix
const GEMMA_MODEL = catModel({ id: 'basalt-gemma-4-12b-it-f8', engine: 'basalt', minVramMiB: 16384, minRamMiB: 16384, context: 8192 })
const QWEN4_MODEL = catModel({ id: 'basalt-qwen4-35b-a3b-nvfp4', engine: 'basalt', minVramMiB: 20000, minRamMiB: 20000, context: 8192 })

/* ============ (1) hardware -> settings tables, per engine (partea 4) ============ */

await check('row 70 (1): llama.cpp - -ngl all + -fa on cand modelul incape (small/mid/large), context tensionat', async () => {
  // large (32 GB): modelul de 8B incape -> offload complet; contextul e plafonat de model
  const tLarge = tuneLlamaCpp(LARGE_GPU, LLAMA_MODEL, {})
  assert.equal(tLarge.ngl, 'all')
  assert.equal(tLarge.flashAttn, 'on')
  // review: -t doar la override (cpuCores = procesoare logice; default-ul motorului ramane)
  assert.equal(tLarge.threads, undefined)
  assert.equal(tuneLlamaCpp(LARGE_GPU, LLAMA_MODEL, { threads: '6' }).threads, 6)
  assert.equal(tLarge.context, 8192)
  // mid (12 GB): tot incape
  const tMid = tuneLlamaCpp(MID_GPU, LLAMA_MODEL, {})
  assert.equal(tMid.ngl, 'all')
  assert.equal(tMid.flashAttn, 'on')
  // small (6 GB): modelul incape (5717 <= 6144) dar memoria limiteaza contextul
  const tSmall = tuneLlamaCpp(SMALL_GPU, LLAMA_MODEL, {})
  assert.equal(tSmall.ngl, 'all')
  assert.equal(tSmall.context, 4096)
  // modelul mare nu incape: fara -ngl/-fa (raman la default auto)
  const tBig = tuneLlamaCpp(LARGE_GPU, BIG_LLAMA, {})
  assert.equal(tBig.ngl, undefined)
  assert.equal(tBig.flashAttn, undefined)
  // CPU-only: fara offload; contextul din RAM-ul disponibil
  const tCpu = tuneLlamaCpp(CPU_ONLY, LLAMA_MODEL, {})
  assert.equal(tCpu.ngl, undefined)
  assert.equal(tCpu.flashAttn, undefined)
  assert.equal(tCpu.threads, undefined)
  assert.equal(tCpu.context, 8192)
  // Apple silicon unified: modelul incape in memoria unificata -> offload complet
  const tApple = tuneLlamaCpp(APPLE, LLAMA_MODEL, {})
  assert.equal(tApple.ngl, 'all')
  assert.equal(tApple.flashAttn, 'on')
  // fara model nu se tuneaza nimic din ce tine de model
  const tNoModel = tuneLlamaCpp(LARGE_GPU, null, {})
  assert.equal(tNoModel.ngl, undefined)
  assert.equal(tNoModel.context, 0)
  assert.equal(tNoModel.threads, undefined)
})

await check('row 70 (1): llama.cpp - speculatia doar cand modelul si build-ul o suportă (supportsSpec)', async () => {
  const tSpec = tuneLlamaCpp(LARGE_GPU, SPEC_MODEL, {})
  assert.equal(tSpec.specType, 'ngram-mod')
  const tNoSpec = tuneLlamaCpp(LARGE_GPU, LLAMA_MODEL, {})
  assert.equal(tNoSpec.specType, undefined)
  // un model care nu o suportă: nici un override nu o poate porni (row 70)
  const tOverride = tuneLlamaCpp(LARGE_GPU, LLAMA_MODEL, { spec: 'on' })
  assert.equal(tOverride.specType, undefined)
  // oprirea speculatiei e permisa
  const tOff = tuneLlamaCpp(LARGE_GPU, SPEC_MODEL, { spec: 'off' })
  assert.equal(tOff.specType, undefined)
})

await check('row 70 (1): Ollama - num_ctx din memorie + FA/KV quantizat doar pe GPU (env vars documentate)', async () => {
  // large GPU: FA 1 + KV q8_0 (recomandat cand nu e f16), context din memorie
  // review: plafonul e cel auto al row 56 (32768), nu contextul de catalog
  // (catalogul Ollama nu poarta maximul modelului); memoria nu e limita aici
  const oLarge = tuneOllama(LARGE_GPU, OLLAMA_MODEL, {})
  assert.equal(oLarge.env.OLLAMA_CONTEXT_LENGTH, '32768')
  assert.equal(oLarge.contextBound, false)
  // memoria e limita: 5 GB GPU, model de 4 GB -> 1 GB / 64 KiB = 16384 tokeni
  const oTight = tuneOllama(gpu('Tight', 5120), OLLAMA_MODEL, {})
  assert.equal(oTight.contextLength, 16384)
  assert.equal(oTight.contextBound, true)
  assert.equal(oLarge.env.OLLAMA_FLASH_ATTENTION, '1')
  assert.equal(oLarge.env.OLLAMA_KV_CACHE_TYPE, 'q8_0')
  // small GPU: buget GPU -> FA + KV (decizia din tuning.ts:150-152: FA + KV
  // q8_0 cand bugetul e GPU, indiferent de marimea modelului)
  const oSmall = tuneOllama(SMALL_GPU, OLLAMA_MODEL, {})
  assert.equal(oSmall.env.OLLAMA_FLASH_ATTENTION, '1')
  assert.equal(oSmall.env.OLLAMA_KV_CACHE_TYPE, 'q8_0')
  // modelul mare pe GPU: FA tot '1' (Ollama face offload partial singur)
  const oBigModel = tuneOllama(SMALL_GPU, catModel({ engine: 'ollama', minVramMiB: 8192, minRamMiB: 8192 }), {})
  assert.equal(oBigModel.env.OLLAMA_FLASH_ATTENTION, '1')
  // CPU-only: contextul tot se trimite (din RAM), dar fara FA/KV
  const oCpu = tuneOllama(CPU_ONLY, OLLAMA_MODEL, {})
  assert.equal(oCpu.env.OLLAMA_CONTEXT_LENGTH, '32768')
  assert.equal(oCpu.env.OLLAMA_FLASH_ATTENTION, undefined)
  // fara model: niciun env (default-urile motorului)
  const oNoModel = tuneOllama(CPU_ONLY, null, {})
  assert.deepEqual(Object.keys(oNoModel.env), [])
  // un override explicit poate OPRI flash attention ('0'), doar atat
  const oOverrideOff = tuneOllama(LARGE_GPU, OLLAMA_MODEL, { flashAttention: 'off' })
  assert.equal(oOverrideOff.env.OLLAMA_FLASH_ATTENTION, '0')
  // review: fara FA cuantizarea KV nu se aplica (faq), deci tipul nu se trimite
  assert.equal(oOverrideOff.env.OLLAMA_KV_CACHE_TYPE, undefined)
  // 'auto' lasa FA la Ollama (nimic trimis)
  assert.equal(tuneOllama(LARGE_GPU, OLLAMA_MODEL, { flashAttention: 'auto' }).env.OLLAMA_FLASH_ATTENTION, undefined)
  // un context ales explicit devine num_ctx (contextBound)
  assert.equal(tuneOllama(LARGE_GPU, OLLAMA_MODEL, { contextLength: '16384' }).contextBound, true)
})

await check('row 70 (1): Strata - MTP (--set spec=N) doar pentru familia Qwen; notite drafter pentru restul', async () => {
  // review: MTP 5 doar pentru Flash-Next (familiile qwen/coder) pe o placa de
  // 32 GB (sweep-ul owner-ului pe RTX 5090); altfel default-ul Strata (4)
  const sQwen = tuneStrata(LARGE_GPU, 'qwen', null, {})
  assert.equal(sQwen.spec, 5)
  assert.equal(tuneStrata(LARGE_GPU, 'coder', null, {}).spec, 5)
  assert.equal(tuneStrata(MID_GPU, 'qwen', null, {}).spec, undefined)
  assert.equal(tuneStrata(CPU_ONLY, 'qwen', null, {}).spec, undefined)
  // Qwen3.6 / alte familii Qwen: alte default-uri documentate, nimic trimis
  assert.equal(tuneStrata(LARGE_GPU, 'qwen36', null, {}).spec, undefined)
  assert.equal(tuneStrata(LARGE_GPU, 'qwen3.8-flash-next', null, {}).spec, undefined)
  // Inkling-2-Mini: "drafts with DFlash 2 and nothing else" (STRATA-MODELS.md)
  const sInkling = tuneStrata(LARGE_GPU, 'inkling-2-mini', null, {})
  assert.equal(sInkling.spec, undefined)
  assert.ok(sInkling.drafterNote !== undefined && sInkling.drafterNote.includes('DFlash 2'))
  // Hy4-Flash: "built-in DFly2 drafter" (STRATA-MODELS.md)
  const sHy4 = tuneStrata(LARGE_GPU, 'hy4-flash', null, {})
  assert.equal(sHy4.spec, undefined)
  assert.ok(sHy4.drafterNote !== undefined && sHy4.drafterNote.includes('DFly2'))
  // overrides valide
  const sOverride = tuneStrata(LARGE_GPU, 'qwen', null, { spec: '8', context: '64k', kv: 'q4_0', drafting: 'mtp', mtp: 'off' })
  assert.equal(sOverride.spec, 8)
  assert.equal(sOverride.context, '64k')
  assert.equal(sOverride.kv, 'q4_0')
  assert.equal(sOverride.drafting, 'mtp')
  assert.equal(sOverride.mtp, 'off')
  // fara model: niciun --set
  const sNoModel = tuneStrata(LARGE_GPU, null, null, {})
  assert.equal(sNoModel.spec, undefined)
})

await check('row 70 (1): Basalt - kv cache-ul recomandat de docs per model (gemma fp16, Qwen int8)', async () => {
  // docs/configuration/models/index.md:142: Gemma 4 acceptă doar fp16/fp8;
  // Qwen4-35B-A3B int8 recomandat; Qwen3.8-27B int8 (prefixe din catalog.json)
  assert.equal(tuneBasalt(LARGE_GPU, GEMMA_MODEL, {}).kv, 'fp16')
  assert.equal(tuneBasalt(LARGE_GPU, QWEN4_MODEL, {}).kv, 'int8')
  assert.equal(basaltKvFor(catModel({ id: 'basalt-qwen3.8-27b-quasar-nvfp4', engine: 'basalt' })), 'int8')
  // model necunoscut: fp16 (acceptat universal, index.md:142)
  assert.equal(tuneBasalt(LARGE_GPU, null, {}).kv, 'fp16')
  // maxContext din contextul tensionat, plafonat de contextul modelului
  const bTuned = tuneBasalt(LARGE_GPU, GEMMA_MODEL, {})
  assert.equal(bTuned.maxContext, 8192)
  assert.equal(tuneBasalt(LARGE_GPU, catModel({ engine: 'basalt', context: 2048 }), {}).maxContext, 2048)
  // CPU-only: gpu 0
  assert.equal(tuneBasalt(CPU_ONLY, GEMMA_MODEL, {}).gpu, 0)
  // overrides
  const bOverride = tuneBasalt(LARGE_GPU, GEMMA_MODEL, { kv: 'fp8', gpu: '1' })
  assert.equal(bOverride.kv, 'fp8')
  assert.equal(bOverride.gpu, 1)
  // pe GPU cu model care nu incape: tot 0 (safe)
  assert.equal(tuneBasalt(LARGE_GPU, catModel({ engine: 'basalt', minVramMiB: 99999, minRamMiB: 99999 }), {}).gpu, 0)
})

await check('row 70 (1): tuneContext - memoria dupa greutate, plafonata de contextul maxim (maxContext ?? context)', async () => {
  const tLarge = tuneContext(LARGE_GPU, LLAMA_MODEL)
  assert.equal(tLarge.context, 8192)
  assert.equal(tLarge.cap, 8192)
  assert.equal(tLarge.memoryBound, false)
  const tSmall = tuneContext(SMALL_GPU, LLAMA_MODEL)
  assert.equal(tSmall.context, 4096)
  assert.equal(tSmall.memoryBound, true)
  // plafonul: maxContext bate contextul din catalog
  const capped = tuneContext(LARGE_GPU, catModel({ maxContext: 2048, context: 8192 }))
  assert.equal(capped.context, 2048)
  // fara model: 0 (default-ul motorului)
  assert.equal(tuneContext(LARGE_GPU, null).context, 0)
  // Apple unified: greutatea e minRamMiB (aceeasi memorie)
  const tApple = tuneContext(APPLE, LLAMA_MODEL)
  assert.equal(tApple.cap, 8192)
})

await check('row 70 (1): formatContext + tuningSummaryLine (linia simpla din UI)', async () => {
  assert.equal(formatContext(4096), '4k')
  assert.equal(formatContext(2048), '2k')
  assert.equal(formatContext(65536), '64k')
  assert.equal(formatContext(1536), '1.5k')
  assert.equal(formatContext(0), '0')
  const line = tuningSummaryLine('llamacpp', LARGE_GPU, ['full GPU', '64k context', 'MTP 5'])
  assert.equal(line, 'Tuned for RTX 5090, 32 GB: full GPU, 64k context, MTP 5')
})

/* ============ (1) argv/env builders vs documented flags (partea 4) ============ */

// Allow-list-urile sunt construite din flag-urile/variabilele DOCUMENTATE,
// citate in engineCommands.ts/tuning.ts. Positive control: un flag inventat
// e prins de acelasi control (ca in test-setup.mjs, S4).
const LLAMA_DOC_FLAGS = new Set(['-m', '--host', '--port', '-c', '--api-key', '--alias', '-ngl', '-fa', '-t', '--spec-type'])
const OLLAMA_DOC_ENV = new Set(['OLLAMA_HOST', 'OLLAMA_CONTEXT_LENGTH', 'OLLAMA_FLASH_ATTENTION', 'OLLAMA_KV_CACHE_TYPE'])
const STRATA_DOC_FLAGS = new Set(['launch', '--family', '--model', '--yes', '--no-tui', '--set', '--context', '--kv', '--drafting', '--mtp'])

function undocumentedLlamaArgs(args) {
  return args.filter((a) => a.startsWith('-') && !LLAMA_DOC_FLAGS.has(a))
}
function undocumentedStrataArgs(args) {
  return args.filter((a) => a.startsWith('-') && !STRATA_DOC_FLAGS.has(a))
}

await check('row 70 (4): llama.cpp argv doar cu flag-uri documentate (positive control inclus)', async () => {
  // positive control: un flag inventat e prins
  assert.deepEqual(undocumentedLlamaArgs(['-m', 'x', '--flash', 'on']), ['--flash'])
  const cmd = llamacppServerCommand('/bin/llama-server', {
    modelPath: '/m/m.gguf', port: 4321, context: 4096, apiKey: 'k', alias: 'm',
    tuning: { ngl: 'all', flashAttn: 'on', threads: 8, specType: 'ngram-mod' },
  })
  assert.deepEqual(undocumentedLlamaArgs(cmd.args), [])
  // valorile exacte, in perechi
  const at = (flag) => cmd.args[cmd.args.indexOf(flag) + 1]
  assert.equal(at('-ngl'), 'all')
  assert.equal(at('-fa'), 'on')
  assert.equal(at('-t'), '8')
  assert.equal(at('-c'), '4096')
  assert.equal(at('--spec-type'), 'ngram-mod')
  // fara tuning: niciun flag de tuning (comportamentul anterior, row 70)
  const plain = llamacppServerCommand('/bin/llama-server', { modelPath: '/m/m.gguf', port: 4321 })
  assert.equal(plain.args.includes('-ngl'), false)
  assert.equal(plain.args.includes('-fa'), false)
  assert.equal(plain.args.includes('-t'), false)
  assert.equal(plain.args.includes('--spec-type'), false)
})

await check('row 70 (4): Ollama env doar cu variabile documentate (positive control inclus)', async () => {
  // positive control: o variabila inventata nu e in lista documentata
  assert.equal(OLLAMA_DOC_ENV.has('OLLAMA_FAKE'), false)
  const tuned = ollamaServeCommand('/bin/ollama', 4321, { contextLength: 8192, flashAttention: '1', kvCacheType: 'q8_0' })
  assert.ok(Object.keys(tuned.env).every((k) => OLLAMA_DOC_ENV.has(k)), JSON.stringify(Object.keys(tuned.env)))
  assert.equal(tuned.env.OLLAMA_CONTEXT_LENGTH, '8192')
  assert.equal(tuned.env.OLLAMA_FLASH_ATTENTION, '1')
  assert.equal(tuned.env.OLLAMA_KV_CACHE_TYPE, 'q8_0')
  // fara tuning: doar OLLAMA_HOST (comportamentul anterior)
  const plain = ollamaServeCommand('/bin/ollama', 4321)
  assert.deepEqual(Object.keys(plain.env), ['OLLAMA_HOST'])
  // kv f16 (default) nu se emite
  const f16 = ollamaServeCommand('/bin/ollama', 4321, { kvCacheType: 'f16' })
  assert.equal(f16.env.OLLAMA_KV_CACHE_TYPE, undefined)
})

await check('row 70 (4): Strata argv doar cu flag-uri documentate; MTP prin --set spec=N (positive control inclus)', async () => {
  // positive control: '--spec' NU e un flag de launch Strata (MotorControlReach
  // ajunge la motor prin --set spec=N, TERMINAL_LAUNCH.md)
  assert.deepEqual(undocumentedStrataArgs(['--spec', '5']), ['--spec'])
  const cmd = strataLaunchCommand('/bin/strata', {
    family: 'qwen', model: 'SQ-15',
    tuning: { spec: 5, context: '64k', kv: 'q4_0', drafting: 'mtp', mtp: 'off' },
  })
  assert.deepEqual(undocumentedStrataArgs(cmd.args), [])
  const setIdx = cmd.args.indexOf('--set')
  assert.ok(setIdx >= 0 && cmd.args[setIdx + 1] === 'spec=5')
  assert.equal(cmd.args[cmd.args.indexOf('--context') + 1], '64k')
  assert.equal(cmd.args[cmd.args.indexOf('--kv') + 1], 'q4_0')
  assert.equal(cmd.args[cmd.args.indexOf('--drafting') + 1], 'mtp')
  assert.equal(cmd.args[cmd.args.indexOf('--mtp') + 1], 'off')
  // fara tuning: doar flag-urile de launch de baza
  const plain = strataLaunchCommand('/bin/strata', { family: 'hy4-flash', model: 'H4' })
  assert.deepEqual(plain.args, ['launch', '--family', 'hy4-flash', '--model', 'H4', '--yes', '--no-tui'])
})

await check('row 70 (1,4): Basalt config - kv cache fp16 ca default documentat (Gemma refuza int8)', async () => {
  const cfg = buildBasaltConfig({ modelPath: '/m/g.basalt', configDir: '/m', alias: 'g', maxContext: 8192, port: 4321 })
  // docs/configuration/models/index.md:142: "A model refuses another model's
  // values"; Gemma 4 doar fp16/fp8, fp16 acceptat universal -> default fp16
  assert.equal(cfg.models[0].kv, 'fp16')
  assert.equal(cfg.models[0]['max-context'], 8192)
})

/* ============ (3) warm-up speed parsing (shapes din docs) ============ */

await check('row 70 (3): warmUpSpeed - eval stats Ollama (determinist) si usage OpenAI shape', async () => {
  // Ollama: eval_count = tokeni generate, eval_duration in ns (api/generate.md:252-255)
  const ollamaSpeed = await warmUpSpeed({
    baseUrl: 'http://127.0.0.1:1', kind: 'ollama', model: 'm',
    fetchImpl: async () => new Response(JSON.stringify({ eval_count: 18, eval_duration: 52479709, done: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
  })
  // 18 / 0.052479709 s = 342.98... -> 343 (round 1 zecimala)
  assert.equal(ollamaSpeed, 343)
  // OpenAI shape (llama.cpp /v1/chat/completions): usage.completion_tokens (README:1617-1628)
  const openaiSpeed = await warmUpSpeed({
    baseUrl: 'http://127.0.0.1:1', kind: 'openai', model: 'm',
    fetchImpl: async () => new Response(JSON.stringify({ usage: { completion_tokens: 20 } }), { status: 200 }),
  })
  assert.ok(typeof openaiSpeed === 'number' && openaiSpeed > 0 && Number.isFinite(openaiSpeed))
  // review: timings.predicted_per_second (llama.cpp README "Timings and context
  // usage", Strata api-docs README "timings") bate timpul real al cererii
  const timed = await warmUpSpeed({
    baseUrl: 'http://127.0.0.1:1', kind: 'openai', model: 'm',
    fetchImpl: async () => new Response(JSON.stringify({ usage: { completion_tokens: 35 }, timings: { predicted_n: 35, predicted_ms: 661.064, predicted_per_second: 52.94494935437416 } }), { status: 200 }),
  })
  assert.equal(timed, 52.9)
  // cererea cere un raspuns de cateva zeci de tokeni (nu un 'ok' de 2 tokeni)
  let sent = null
  await warmUpSpeed({
    baseUrl: 'http://127.0.0.1:1', kind: 'openai', model: 'm',
    fetchImpl: async (_url, init) => { sent = JSON.parse(init.body); return new Response('{}', { status: 200 }) },
  })
  assert.equal(sent.max_tokens, 64)
})

await check('row 70 (3): warmUpSpeed esueaza curat (null), nu arunca', async () => {
  // fetch arunca (motorul nu raspunde)
  assert.equal(await warmUpSpeed({ baseUrl: 'http://127.0.0.1:1', kind: 'openai', model: 'm', fetchImpl: async () => { throw new Error('nope') } }), null)
  // HTTP non-2xx
  assert.equal(await warmUpSpeed({ baseUrl: 'http://127.0.0.1:1', kind: 'openai', model: 'm', fetchImpl: async () => new Response('err', { status: 500 }) }), null)
  // 2xx dar fara usage/eval stats
  assert.equal(await warmUpSpeed({ baseUrl: 'http://127.0.0.1:1', kind: 'openai', model: 'm', fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }) }), null)
  // JSON invalid
  assert.equal(await warmUpSpeed({ baseUrl: 'http://127.0.0.1:1', kind: 'ollama', model: 'm', fetchImpl: async () => new Response('not json', { status: 200 }) }), null)
})

/* ============ fake engine CLIs care inregistreaza argv/env (partea 4) ============ */

/**
 * Fake llama-server: inregistreaza argv + env Ollama_* (ca sa poata fi
 * folosit si pentru ollama) intr-un fisier de record; serveste /health si
 * /v1/chat/completions (usage.completion_tokens 20, forma din
 * tools/server/README.md:1617-1628). OOM_ON_TUNED: iese cu 'CUDA out of
 * memory' cand vede -ngl all (lansearea tensionata); ALWAYS_FAIL: iese mereu.
 */
function writeFakeLlamaServer(binPath, opts) {
  mkdirSync(dirname(binPath), { recursive: true })
  const script = [
    '#!/usr/bin/env node',
    '// Row 70 gate fake: inregistreaza argv/env, serveste /health + /v1/chat/completions.',
    "const http = require('node:http')",
    "const fs = require('node:fs')",
    `const RECORD = ${JSON.stringify(opts.recordFile)}`,
    `const OOM_ON_TUNED = ${opts.oomOnTuned ? 'true' : 'false'}`,
    `const ALWAYS_FAIL = ${opts.alwaysFail ? 'true' : 'false'}`,
    'const args = process.argv.slice(2)',
    'try {',
    '  fs.appendFileSync(RECORD, JSON.stringify({ argv: args, env: {',
    '    OLLAMA_CONTEXT_LENGTH: process.env.OLLAMA_CONTEXT_LENGTH ?? null,',
    '    OLLAMA_FLASH_ATTENTION: process.env.OLLAMA_FLASH_ATTENTION ?? null,',
    '    OLLAMA_KV_CACHE_TYPE: process.env.OLLAMA_KV_CACHE_TYPE ?? null,',
    "  } }) + '\\n')",
    '} catch { /* record file optional */ }',
    'if (ALWAYS_FAIL) { console.error("fake failure"); process.exit(1) }',
    "if (OOM_ON_TUNED && args.includes('-ngl') && args[args.indexOf('-ngl') + 1] === 'all') {",
    '  console.error("CUDA out of memory (fake)")',
    '  process.exit(1)',
    '}',
    "const pi = args.indexOf('--port')",
    'const port = pi >= 0 ? Number(args[pi + 1]) : 0',
    'const server = http.createServer((req, res) => {',
    "  if (req.method === 'GET' && req.url === '/health') {",
    "    res.writeHead(200, { 'content-type': 'application/json' })",
    "    res.end('{}')",
    '    return',
    '  }',
    "  if (req.method === 'POST' && req.url === '/v1/chat/completions') {",
    "    let body = ''",
    "    req.on('data', (c) => { body += c })",
    "    req.on('end', () => {",
    "      res.writeHead(200, { 'content-type': 'application/json' })",
    "      res.end(JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } }))",
    '    })',
    '    return',
    '  }',
    '  res.writeHead(404)',
    '  res.end()',
    '})',
    "server.listen(port, '127.0.0.1')",
  ].join('\n')
  writeFileSync(binPath, script)
  chmodSync(binPath, 0o755)
}

/** Fake ollama: bound pe OLLAMA_HOST (ca in docs), serveste /api/version si
 *  /api/generate cu eval stats deterministe (18 tokeni / 52479709 ns). */
function writeFakeOllama(binPath, opts) {
  mkdirSync(dirname(binPath), { recursive: true })
  const script = [
    '#!/usr/bin/env node',
    '// Row 70 gate fake ollama: inregistreaza argv/env, serveste /api/version + /api/generate.',
    "const http = require('node:http')",
    "const fs = require('node:fs')",
    `const RECORD = ${JSON.stringify(opts.recordFile)}`,
    'const args = process.argv.slice(2)',
    'const host = process.env.OLLAMA_HOST || "127.0.0.1:0"',
    'try {',
    '  fs.appendFileSync(RECORD, JSON.stringify({ argv: args, env: {',
    '    OLLAMA_HOST: process.env.OLLAMA_HOST ?? null,',
    '    OLLAMA_CONTEXT_LENGTH: process.env.OLLAMA_CONTEXT_LENGTH ?? null,',
    '    OLLAMA_FLASH_ATTENTION: process.env.OLLAMA_FLASH_ATTENTION ?? null,',
    '    OLLAMA_KV_CACHE_TYPE: process.env.OLLAMA_KV_CACHE_TYPE ?? null,',
    "  } }) + '\\n')",
    '} catch { /* record file optional */ }',
    'const idx = host.lastIndexOf(":")',
    'const server = http.createServer((req, res) => {',
    "  if (req.method === 'GET' && req.url === '/api/version') {",
    "    res.writeHead(200, { 'content-type': 'application/json' })",
    "    res.end(JSON.stringify({ version: '0.0.0-fake' }))",
    '    return',
    '  }',
    "  if (req.method === 'POST' && req.url === '/api/generate') {",
    "    res.writeHead(200, { 'content-type': 'application/json' })",
    "    res.end(JSON.stringify({ model: 'fx-model:latest', eval_count: 18, eval_duration: 52479709, done: true }))",
    '    return',
    '  }',
    '  res.writeHead(404)',
    '  res.end()',
    '})',
    `server.listen(Number(host.slice(idx + 1)), host.slice(0, idx))`,
  ].join('\n')
  writeFileSync(binPath, script)
  chmodSync(binPath, 0o755)
}

/** Fake strata: bound pe PORT (baked), serveste /v1/models; iese 0 pe --stop. */
function writeFakeStrata(binPath, opts) {
  mkdirSync(dirname(binPath), { recursive: true })
  const script = [
    '#!/usr/bin/env node',
    '// Row 70 gate fake strata: inregistreaza argv, serveste /v1/models.',
    "const http = require('node:http')",
    "const fs = require('node:fs')",
    `const RECORD = ${JSON.stringify(opts.recordFile)}`,
    `const PORT = ${opts.port}`,
    'const args = process.argv.slice(2)',
    'try {',
    "  fs.appendFileSync(RECORD, JSON.stringify({ argv: args }) + '\\n')",
    '} catch { /* record file optional */ }',
    "if (args.includes('--stop')) process.exit(0)",
    'const server = http.createServer((req, res) => {',
    "  if (req.method === 'GET' && req.url === '/v1/models') {",
    "    res.writeHead(200, { 'content-type': 'application/json' })",
    "    res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-strata-model', object: 'model' }] }))",
    '    return',
    '  }',
    '  res.writeHead(404)',
    '  res.end()',
    '})',
    "server.listen(PORT, '127.0.0.1')",
  ].join('\n')
  writeFileSync(binPath, script)
  chmodSync(binPath, 0o755)
}

/* ============ manager integration (fake engines, porturi ephemere) ============ */

const madeManagers = []

function baseSettings() {
  return {
    endpoints: [],
    defaultModel: null,
    contextReserveTokens: 1024,
    speedDivisor: 4,
    confirmDestructive: true,
    maxSteps: 12,
    systemPrompt: 'x',
    fetchUrls: true,
    modelConfigs: [],
    searchEndpoint: '',
    setupDismissed: false,
    modelsDir: null,
    keepEnginesRunning: false,
    hfToken: '',
  }
}

const FX_CATALOG = [
  {
    id: 'fx-gguf', engine: 'llamacpp', label: 'Fx GGUF', sizeBytes: 100,
    minVramMiB: 5717, minRamMiB: 6144, context: 4096,
    source: { kind: 'hf', repo: 'fx/repo', file: 'm.gguf', sha256: 'e'.repeat(64) },
    sourceUrl: 'https://example.invalid/fx', checkedAt: '2026-12-16',
  },
  {
    id: 'fx-ollama', engine: 'ollama', label: 'Fx Ollama', sizeBytes: 100,
    minVramMiB: 4096, minRamMiB: 4096, context: 2048,
    source: { kind: 'ollama', tag: 'fx-model:latest' },
    sourceUrl: 'https://example.invalid/fx-ollama', checkedAt: '2026-12-16',
  },
  {
    id: 'fx-strata-qwen', engine: 'strata', label: 'Fx Strata Qwen', sizeBytes: 100,
    minVramMiB: 8192, minRamMiB: 8192, context: 32768,
    source: { kind: 'strata', family: 'qwen', model: 'IQ3_XXS' },
    sourceUrl: 'https://example.invalid/fx-strata-qwen', checkedAt: '2026-12-16',
  },
  {
    id: 'fx-strata-inkling', engine: 'strata', label: 'Fx Strata Inkling', sizeBytes: 100,
    minVramMiB: 4096, minRamMiB: 4096, context: 16384,
    source: { kind: 'strata', family: 'inkling-2-mini', model: 'SQ-10' },
    sourceUrl: 'https://example.invalid/fx-strata-inkling', checkedAt: '2026-12-16',
  },
]

function makeTuningManager(overrides = {}) {
  const settings = baseSettings()
  const progress = { events: [] }
  const deps = {
    enginesDir: overrides.enginesDir,
    modelsDir: overrides.modelsDir,
    getSettings: () => settings,
    setSettings: (next) => {
      settings.endpoints = next.endpoints
      settings.defaultModel = next.defaultModel
      settings.hfToken = next.hfToken
      settings.modelConfigs = next.modelConfigs
      return settings
    },
    sendProgress: (p) => progress.events.push(p),
    hardware: overrides.hardware ?? (async () => LARGE_GPU),
    // probePort injectat null: NICIODATA nu se sondeaza porturile reale
    // (11434/1234/8080/8091); portInUse injectat false la fel
    probePort: async () => null,
    probeStrataSignal: async () => false,
    portInUse: async () => false,
    catalog: () => FX_CATALOG,
    findPort: async () => await freePort(),
    ...(overrides.ollamaBaseUrl ? { ollamaBaseUrl: overrides.ollamaBaseUrl } : {}),
    ...(overrides.ollamaPort ? { ollamaPort: overrides.ollamaPort } : {}),
    ...(overrides.strataBaseUrl ? { strataBaseUrl: overrides.strataBaseUrl } : {}),
    ...(overrides.strataPort !== undefined ? { strataPort: overrides.strataPort } : {}),
    ...(overrides.warmUp ? { warmUp: overrides.warmUp } : {}),
    ...(overrides.buildCommand ? { buildCommand: overrides.buildCommand } : {}),
    homeDir: overrides.homeDir ?? mkdtempSync(join(tempRoot, 'tune-home-')),
    pathEnv: '',
    localAppData: mkdtempSync(join(tempRoot, 'tune-local-')),
  }
  const mgr = new SetupManager(deps)
  madeManagers.push(mgr)
  return { mgr, settings, progress, deps }
}

await spawnCheck('row 70 (1,4): fake llama-server inregistreaza argv-ul tensionat; viteza de warm-up ajunge in mesajul de done', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-ll-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'tune-ll-models-'))
  writeFileSync(join(modelsDir, 'm.gguf'), 'fixture')
  const recordFile = join(enginesDir, 'record-llama.jsonl')
  writeFakeLlamaServer(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), { recordFile, oomOnTuned: false, alwaysFail: false })
  const { mgr, progress } = makeTuningManager({ enginesDir, modelsDir: () => modelsDir, hardware: async () => LARGE_GPU })
  const { taskId } = mgr.start('llamacpp', 'fx-gguf')
  const done = await waitForPhase(progress, taskId, 'done')
  assert.ok(done.message.includes('llama-server is running at'), done.message)
  // warm-up real impotriva fake-ului: usage.completion_tokens 20 -> viteza > 0
  assert.match(done.message, /warm-up [\d.]+ tok\/s/)
  const records = readRecords(recordFile)
  assert.equal(records.length, 1)
  const argv = records[0].argv
  const at = (flag) => argv[argv.indexOf(flag) + 1]
  assert.equal(at('-ngl'), 'all')
  assert.equal(at('-fa'), 'on')
  assert.equal(argv.includes('-t'), false)
  assert.equal(at('-c'), '4096')
  assert.equal(argv.includes('--spec-type'), false)
})

await spawnCheck('row 70 (3): o lansare tensionata care pica (fake OOM) e reincercata o data cu safe defaults si spune asta', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-oom-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'tune-oom-models-'))
  writeFileSync(join(modelsDir, 'm.gguf'), 'fixture')
  const recordFile = join(enginesDir, 'record-oom.jsonl')
  writeFakeLlamaServer(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), { recordFile, oomOnTuned: true, alwaysFail: false })
  const { mgr, progress } = makeTuningManager({ enginesDir, modelsDir: () => modelsDir, hardware: async () => LARGE_GPU })
  const { taskId } = mgr.start('llamacpp', 'fx-gguf')
  const done = await waitForPhase(progress, taskId, 'done')
  assert.ok(done.message.includes('retried once with safe defaults'), done.message)
  assert.match(done.message, /out of memory/i)
  const records = readRecords(recordFile)
  assert.equal(records.length, 2)
  // prima lansare: tensionata (-ngl all); a doua: safe (fara -ngl)
  const at0 = (flag) => records[0].argv[records[0].argv.indexOf(flag) + 1]
  assert.equal(at0('-ngl'), 'all')
  assert.equal(records[1].argv.includes('-ngl'), false)
})

await spawnCheck('row 70 (3): o lansare care nu e tensionata nu se reincerce (o singura incercare, faza error)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-nr-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'tune-nr-models-'))
  writeFileSync(join(modelsDir, 'm.gguf'), 'fixture')
  const recordFile = join(enginesDir, 'record-nr.jsonl')
  writeFakeLlamaServer(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), { recordFile, oomOnTuned: false, alwaysFail: true })
  // CPU-only: fits=false, fara spec -> tuned=false -> fara retry
  const { mgr, progress } = makeTuningManager({ enginesDir, modelsDir: () => modelsDir, hardware: async () => CPU_ONLY })
  const { taskId } = mgr.start('llamacpp', 'fx-gguf')
  const err = await waitForPhase(progress, taskId, 'error')
  assert.ok(!err.message.includes('retried'), err.message)
  const records = readRecords(recordFile)
  assert.equal(records.length, 1)
})

await spawnCheck('row 70 (1,4): fake ollama inregistreaza env vars documentate; warm-up determinist (343 tok/s)', async () => {
  const ollamaPort = await freePort()
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-ol-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'tune-ol-models-'))
  const recordFile = join(enginesDir, 'record-ollama.jsonl')
  writeFakeOllama(join(enginesDir, 'ollama', 'b1', 'ollama'), { recordFile })
  const { mgr, progress } = makeTuningManager({
    enginesDir, modelsDir: () => modelsDir, hardware: async () => LARGE_GPU,
    ollamaPort, ollamaBaseUrl: `http://127.0.0.1:${ollamaPort}`,
  })
  const { taskId } = mgr.start('ollama', 'fx-ollama')
  const done = await waitForPhase(progress, taskId, 'done')
  assert.ok(done.message.includes('Ollama is running at'), done.message)
  // eval stats deterministe din fake: 18 tokeni / 52479709 ns = 343 tok/s
  assert.ok(done.message.includes('warm-up 343 tok/s'), done.message)
  const records = readRecords(recordFile)
  assert.equal(records.length, 1)
  assert.deepEqual(records[0].argv, ['serve'])
  assert.equal(records[0].env.OLLAMA_CONTEXT_LENGTH, '32768')
  assert.equal(records[0].env.OLLAMA_FLASH_ATTENTION, '1')
  assert.equal(records[0].env.OLLAMA_KV_CACHE_TYPE, 'q8_0')
})

await spawnCheck('review row 70: contextul Ollama limitat de memorie devine num_ctx-ul per model (modelConfigs); un override al utilizatorului ramane', async () => {
  const ollamaPort = await freePort()
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-olctx-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'tune-olctx-models-'))
  const recordFile = join(enginesDir, 'record-ollama.jsonl')
  writeFakeOllama(join(enginesDir, 'ollama', 'b1', 'ollama'), { recordFile })
  // 5 GB GPU, model de 4 GB: 1 GB pentru KV -> 16384 tokeni (sub plafonul 32768)
  const { mgr, progress, settings } = makeTuningManager({
    enginesDir, modelsDir: () => modelsDir, hardware: async () => gpu('Tight', 5120),
    ollamaPort, ollamaBaseUrl: `http://127.0.0.1:${ollamaPort}`,
  })
  // un override pus de utilizator pentru alta conexiune nu se atinge
  settings.modelConfigs = [{ key: 'other::fx-model:latest', contextWindow: 4096 }]
  const { taskId } = mgr.start('ollama', 'fx-ollama')
  await waitForPhase(progress, taskId, 'done')
  const mine = settings.modelConfigs.find((c) => c.key === 'purr:ollama::fx-model:latest')
  assert.ok(mine, JSON.stringify(settings.modelConfigs))
  assert.equal(mine.contextWindow, 16384)
  // portul nu e 11434: candidatul auto-ollama e alt server, nu primeste nimic
  assert.equal(settings.modelConfigs.some((c) => c.key.startsWith('auto-ollama::')), false)
  assert.equal(settings.modelConfigs.find((c) => c.key === 'other::fx-model:latest').contextWindow, 4096)
  assert.equal(readRecords(recordFile)[0].env.OLLAMA_CONTEXT_LENGTH, '16384')
  await mgr.stop('ollama')
  // a doua pornire: o valoare existenta (pusa de utilizator in Connections) nu e suprascrisa
  mine.contextWindow = 12000
  const { taskId: t2 } = mgr.start('ollama', 'fx-ollama')
  await waitForPhase(progress, t2, 'done')
  assert.equal(settings.modelConfigs.find((c) => c.key === 'purr:ollama::fx-model:latest').contextWindow, 12000)
  await mgr.stop('ollama')
})

await spawnCheck('row 70 (1,4): fake strata inregistreaza argv-ul de launch (MTP --set spec=5 pt Qwen, nimic pt Inkling)', async () => {
  const strataPort = await freePort()
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-st-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'tune-st-models-'))
  const recordFile = join(enginesDir, 'record-strata.jsonl')
  writeFakeStrata(join(enginesDir, 'strata', 'b1', 'strata'), { recordFile, port: strataPort })
  const { mgr, progress } = makeTuningManager({
    enginesDir, modelsDir: () => modelsDir, hardware: async () => LARGE_GPU,
    strataPort, strataBaseUrl: `http://127.0.0.1:${strataPort}`,
  })
  const { taskId } = mgr.start('strata', 'fx-strata-qwen')
  const done = await waitForPhase(progress, taskId, 'done')
  assert.ok(done.message.includes('Strata is running at'), done.message)
  // stop-ul (mgr.stop) lanseaza tot fake-ul cu --stop: doar lansarile conteaza
  const launches = () => readRecords(recordFile).filter((r) => !r.argv.includes('--stop'))
  let records = launches()
  assert.equal(records.length, 1)
  assert.ok(records[0].argv.includes('launch'))
  assert.equal(records[0].argv[records[0].argv.indexOf('--set') + 1], 'spec=5')
  assert.equal(records[0].argv[records[0].argv.indexOf('--family') + 1], 'qwen')
  // opreste, apoi familia Inkling: fara --set (nu suportă MTP)
  await mgr.stop('strata')
  const { taskId: taskId2 } = mgr.start('strata', 'fx-strata-inkling')
  const done2 = await waitForPhase(progress, taskId2, 'done')
  assert.ok(done2.message.includes('Strata is running at'), done2.message)
  records = launches()
  assert.equal(records.length, 2)
  assert.equal(records[1].argv.includes('--set'), false)
  await mgr.stop('strata')
})

await spawnCheck('review row 70: download-ul unui pack Strata (care il si porneste) pastreaza viteza de warm-up in mesajul de done', async () => {
  const strataPort = await freePort()
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-stdl-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'tune-stdl-models-'))
  const recordFile = join(enginesDir, 'record-strata.jsonl')
  writeFakeStrata(join(enginesDir, 'strata', 'b1', 'strata'), { recordFile, port: strataPort })
  const warmCalls = []
  const { mgr, progress } = makeTuningManager({
    enginesDir, modelsDir: () => modelsDir, hardware: async () => LARGE_GPU,
    strataPort, strataBaseUrl: `http://127.0.0.1:${strataPort}`,
    warmUp: async (o) => { warmCalls.push(o); return 246.2 },
  })
  const { taskId } = mgr.download({ modelId: 'fx-strata-qwen' })
  const done = await waitForPhase(progress, taskId, 'done')
  assert.equal(done.message, 'Fx Strata Qwen downloaded · warm-up 246.2 tok/s')
  assert.equal(warmCalls.length, 1)
  assert.equal(warmCalls[0].kind, 'openai')
  // aceeasi cheie de tuning ca la start: MTP 5 pe placa de 32 GB
  const launch = readRecords(recordFile).find((r) => !r.argv.includes('--stop'))
  assert.equal(launch.argv[launch.argv.indexOf('--set') + 1], 'spec=5')
  await mgr.stop('strata')
})

/* ============ (2) preview + persistenta + parser-e IPC ============ */

await check('row 70 (2): tuningPreview da o linie simpla + campuri per engine; vllm fara tuning', async () => {
  const ll = tuningPreviewFor('llamacpp', LARGE_GPU, LLAMA_MODEL, {})
  assert.ok(ll.line.startsWith('Tuned for RTX 5090, 32 GB:'), ll.line)
  assert.ok(ll.line.includes('full GPU'))
  assert.ok(ll.line.includes('8k context'))
  assert.ok(!ll.line.includes('threads'), ll.line)
  assert.ok(ll.fields.some((f) => f.key === 'threads' && f.value === ''))
  // un model care nu incape in VRAM pe un GPU: offload partial, nu 'CPU'
  const partial = tuningPreviewFor('llamacpp', LARGE_GPU, BIG_LLAMA, {})
  assert.ok(partial.line.includes('partial GPU (auto)'), partial.line)
  assert.equal(ll.modelId, 'fx-gguf-8b')
  assert.equal(ll.overridden, false)
  assert.ok(ll.fields.some((f) => f.key === 'ngl' && f.value === 'all'))
  // CPU-only: fraza de tintă alta
  const cpu = tuningPreviewFor('llamacpp', CPU_ONLY, LLAMA_MODEL, {})
  assert.ok(cpu.line.includes('16 GB RAM'), cpu.line)
  // Apple silicon: memorie unificata
  const apple = tuningPreviewFor('llamacpp', APPLE, LLAMA_MODEL, {})
  assert.ok(apple.line.includes('64 GB unified memory'), apple.line)
  // vllm: niciodata tensionat (repo furnizat de utilizator, row 70)
  const vllm = tuningPreviewFor('vllm', LARGE_GPU, null, {})
  assert.ok(vllm.line.includes('No tuning'))
  assert.equal(vllm.fields.length, 0)
  // overrides -> overridden true
  const ov = tuningPreviewFor('llamacpp', LARGE_GPU, LLAMA_MODEL, { context: '16384' })
  assert.equal(ov.overridden, true)
})

await check('row 70 (2): override-urile se salveaza per engine+model si sunt amintite de la un manager nou', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-store-'))
  const { mgr } = makeTuningManager({ enginesDir, hardware: async () => LARGE_GPU })
  const p1 = await mgr.setTuningOverrides('llamacpp', 'fx-gguf', { context: '16384', bogus: 'x' })
  assert.equal(p1.overridden, true)
  // doar override-ul valid e salvat (bogus pică la normalizare)
  const store = JSON.parse(readFileSync(tuningStorePath(enginesDir), 'utf8'))
  assert.deepEqual(store.llamacpp['fx-gguf'], { context: '16384' })
  // un manager nou (stare proaspata) isi aminteste override-urile
  const { mgr: mgr2 } = makeTuningManager({ enginesDir, hardware: async () => LARGE_GPU })
  const p2 = await mgr2.tuningPreview('llamacpp', 'fx-gguf')
  assert.equal(p2.overridden, true)
  assert.equal(p2.fields.find((f) => f.key === 'context').value, '16384')
  // owner 2026-12-17: the preview names the model it was asked for, also one
  // outside the catalog (a custom GGUF): the engine card's inline launch
  // settings match on it and otherwise stayed on 'Reading the settings...'
  assert.equal(p2.modelId, 'fx-gguf')
  const outside = await mgr2.tuningPreview('llamacpp', 'not-in-the-catalog.gguf')
  assert.equal(outside.modelId, 'not-in-the-catalog.gguf')
  // reset (null) sterge intrarea
  const p3 = await mgr2.setTuningOverrides('llamacpp', 'fx-gguf', null)
  assert.equal(p3.overridden, false)
  const store2 = existsSync(tuningStorePath(enginesDir)) ? JSON.parse(readFileSync(tuningStorePath(enginesDir), 'utf8')) : {}
  assert.deepEqual(store2, {})
  // modelId gol: refuz
  await assert.rejects(() => mgr2.setTuningOverrides('llamacpp', '', { context: '4096' }))
  // engine necunoscut: refuz
  await assert.rejects(() => mgr2.tuningPreview('nope', 'fx-gguf'))
})

await check('review row 70: un kv Basalt salvat (int8 pentru Qwen4) supravietuieste citirii tuning.json', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-bkv-'))
  saveTuningOverrides(enginesDir, 'basalt', 'basalt-qwen4-35b-a3b-nvfp4', { kv: 'int8' })
  assert.deepEqual(loadTuningStore(enginesDir).basalt['basalt-qwen4-35b-a3b-nvfp4'], { kv: 'int8' })
  // si tot familia decide la lansare: Gemma refuza int8 (index.md, `kv`)
  assert.equal(tuneBasalt(LARGE_GPU, GEMMA_MODEL, { kv: 'int8' }).kv, 'fp16')
  assert.equal(tuneBasalt(LARGE_GPU, QWEN4_MODEL, { kv: 'nvfp4' }).kv, 'nvfp4')
})

await check('row 70 (2): tuningStore - fisier corrupt ignorat (positive control: unul valid incarcă)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'tune-corrupt-'))
  writeFileSync(tuningStorePath(enginesDir), '{ not json')
  assert.deepEqual(loadTuningStore(enginesDir), {})
  // positive control: un fisier valid se incarca
  saveTuningOverrides(enginesDir, 'ollama', 'm1', { contextLength: '4096' })
  assert.deepEqual(loadTuningStore(enginesDir), { ollama: { m1: { contextLength: '4096' } } })
  // engine-uri necunoscute din fisier sunt drop-ute la incarcare
  const store = JSON.parse(readFileSync(tuningStorePath(enginesDir), 'utf8'))
  store['nope'] = { m: { x: '1' } }
  writeFileSync(tuningStorePath(enginesDir), JSON.stringify(store))
  assert.deepEqual(loadTuningStore(enginesDir), { ollama: { m1: { contextLength: '4096' } } })
})

await check('row 70 (2): parser-ele IPC valideaza payload-urile (engine, modelId, overrides)', async () => {
  // modelId e optionala la preview (fara el: primul model al engine-ului)
  assert.deepEqual(parseTuningPayload({ engine: 'llamacpp' }), { engine: 'llamacpp' })
  assert.deepEqual(parseTuningPayload({ engine: 'llamacpp', modelId: 'm' }), { engine: 'llamacpp', modelId: 'm' })
  assert.throws(() => parseTuningPayload({ engine: 'nope', modelId: 'm' }))
  assert.throws(() => parseTuningPayload({ engine: 'llamacpp', modelId: '' }))
  assert.deepEqual(
    parseTuningSetPayload({ engine: 'ollama', modelId: 'm', overrides: { contextLength: '4096' } }),
    { engine: 'ollama', modelId: 'm', overrides: { contextLength: '4096' } },
  )
  assert.deepEqual(parseTuningSetPayload({ engine: 'ollama', modelId: 'm', overrides: null }), { engine: 'ollama', modelId: 'm', overrides: null })
  assert.throws(() => parseTuningSetPayload({ engine: 'ollama', modelId: 'm', overrides: 'x' }))
  assert.throws(() => parseTuningSetPayload({ engine: 'nope', modelId: 'm', overrides: null }))
  // ENGINE_IDS acopera toate motoarele tensionate (vllm inclus, fara fields)
  for (const e of ['llamacpp', 'ollama', 'strata', 'basalt', 'vllm']) assert.ok(ENGINE_IDS.includes(e), e)
})

await check('row 70 (2): normalizeTuningOverrides pastreaza doar override-urile valide (per engine)', async () => {
  const ll = normalizeTuningOverrides('llamacpp', { ngl: 'all', flashAttn: 'on', context: '4096', threads: '4', spec: 'off', bogus: '1' }, null)
  assert.deepEqual(ll, { ngl: 'all', flashAttn: 'on', context: '4096', threads: '4', spec: 'off' })
  assert.deepEqual(normalizeTuningOverrides('llamacpp', { ngl: 'yes' }, null), {})
  const st = normalizeTuningOverrides('strata', { context: '64K', spec: '0', kv: 'q4_0', drafting: 'mtp', mtp: 'off' }, null)
  assert.deepEqual(st, { context: '64k', kv: 'q4_0', drafting: 'mtp', mtp: 'off' })
  const ol = normalizeTuningOverrides('ollama', { contextLength: '4096', flashAttention: 'on', kvCacheType: 'q8_0', bogus: '1' }, null)
  assert.deepEqual(ol, { contextLength: '4096', flashAttention: 'on', kvCacheType: 'q8_0' })
  // Basalt: kv acceptat doar unde il acceptă modelul (docs, index.md:142)
  assert.deepEqual(normalizeTuningOverrides('basalt', { kv: 'int8' }, GEMMA_MODEL), {})
  assert.deepEqual(normalizeTuningOverrides('basalt', { kv: 'fp8' }, GEMMA_MODEL), { kv: 'fp8' })
  assert.deepEqual(normalizeTuningOverrides('basalt', { kv: 'int8' }, QWEN4_MODEL), { kv: 'int8' })
  // ids de familie reale (catalog.json): gemma refuză int8, qwen4 acceptă
  assert.deepEqual(normalizeTuningOverrides('basalt', { kv: 'int8' }, catModel({ id: 'basalt-gemma-4-27b-it' })), {})
  assert.deepEqual(normalizeTuningOverrides('basalt', { kv: 'int8' }, catModel({ id: 'basalt-qwen4-35b-a3b' })), { kv: 'int8' })
  assert.deepEqual(normalizeTuningOverrides('vllm', { ngl: 'all' }, null), {})
})

/* ============ cleanup + summary ============ */

// opreste tot ce a pornitgate-ul (fakes) si curata directoarele temporare
for (const mgr of madeManagers) {
  try {
    await mgr.stopEnginesNow(1000)
  } catch {
    /* best effort */
  }
}
rmSync(tempRoot, { recursive: true, force: true })

console.log(`${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`)
if (failed > 0) {
  console.log('ENGINE_TUNING_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_ENGINE_TUNING_TESTS_PASSED')
// iesire explicita: un spawn esuat cu timeout lasa un timer care intarzie
// iesirea procesului (knowledge note node-spawn-timeout-enoent)
process.exit(0)