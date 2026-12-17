#!/usr/bin/env node
/**
 * Unit tests for row 17 (setup-probe): the hardware parsers (S1, S2), the
 * pure recommendation rules (S3), validateCatalog against the shipped
 * catalog.json with negative controls (S4), the setup settings fields (S9)
 * and the engine detection (purr folders, PATH, documented locations,
 * running ports). Plus row 18 (setup-download): the release pickers (S5),
 * the downloader against local node:http fakes (S6) and the archive
 * extractors against fixtures built here (S7). Pattern of
 * scripts/test-model-config.mjs: the resolve hook for extensionless relative
 * .ts specifiers, dynamic imports, a check() helper, and a positive control
 * wherever an empty pass would be possible.
 *
 * Nothing here touches the real network (detectEngines always gets an
 * injected probePort; row 18 fetches go to local fakes through the
 * PURR_SETUP_TEST_ORIGIN override) and nothing spawns
 * nvidia-smi/rocm-smi/sysctl (only the pure parsers are tested). The owner's
 * real purr profile is never touched: engine detection runs on mkdtemp
 * directories. Zero external dependencies.
 * Run: node scripts/test-setup.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createZstdCompress, crc32, gzipSync } from 'node:zlib'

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

const hardware = await import('../src/main/domains/setup/internal/hardware.ts')
const { parseNvidiaSmi, parseRocmSmiJson, parseSysctlMemSize, parseSysctlBrand, glibcVersionFromReport, NVIDIA_SMI_QUERY } = hardware
const recommendMod = await import('../src/main/domains/setup/internal/recommend.ts')
const {
  recommend, hardwareBudget, parseComputeCap, parseDriverMajor, glibcAtLeast,
  isStrataSupported, isBasaltSupported, isVllmSupported, unsupportedReasonFor,
  isAmdStrataCard, STRATA_AMD_CARD_LIST,
} = recommendMod
const enginesMod = await import('../src/main/domains/setup/internal/engines.ts')
const { detectEngines, findInPath, isExecutableFile, ENGINE_IDS } = enginesMod
const { validateCatalog, loadCatalog } = await import('../src/main/domains/setup/internal/catalog.ts')
const { DEFAULT_SETTINGS, normalizeSettings } = await import('../src/shared/settings.ts')
// Row 34 (C1): the engine manager's state -> buttons table (pure, shared with
// the renderer: setupView.ts renders from the same functions tested here)
const engineRowMod = await import('../src/shared/engineRow.ts')
const { engineRowButtons, isExternalEngine, EXTERNAL_TITLE } = engineRowMod

// Row 18: the download layer (releases.ts, download.ts, archive.ts and the
// shared source-origin helper). Pure functions plus local fakes only.
const {
  pickAsset, pickUvAsset, digestSha256, fetchLatestRelease, fetchReleaseByTag,
  fetchLlamacppNightlyRelease, clearReleaseCache, RELEASE_CACHE_TTL_MS,
} = await import('../src/main/domains/setup/internal/releases.ts')
const { download, CHECKSUM_MISMATCH_MESSAGE } = await import('../src/main/domains/setup/internal/download.ts')
const {
  extractArchive, assertSafeEntryPath, assertSymlinkTargetInside, detectArchiveKind,
} = await import('../src/main/domains/setup/internal/archive.ts')
const {
  testOriginFromEnv, applyTestOrigin, isAllowedHost, assertFetchable, MAX_REDIRECTS,
  fetchSource, headersForHop,
} = await import('../src/main/domains/setup/internal/sourceOrigin.ts')

let passed = 0
let failed = 0
let skipped = 0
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

/* ================= fixtures ================= */

/** Un HardwareReport complet;Overrides pe campuri. */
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

/** O intrare de catalog completa;Overrides pe campuri. */
function catEntry(overrides = {}) {
  return {
    id: 'fx',
    engine: 'ollama',
    label: 'Fixture model',
    sizeBytes: 1000000000,
    minVramMiB: 1000,
    minRamMiB: 1000,
    context: 8192,
    source: { kind: 'ollama', tag: 'fx:1b' },
    sourceUrl: 'https://example.invalid/tree/main',
    checkedAt: '2026-12-15',
    ...overrides,
  }
}

/**
 * Catalogul fixture pentru S3: limite documentate in comment dupa rolul din
 * teste; valorile nu conteaza decat prin minVramMiB/minRamMiB/sizeBytes.
 */
const FX_CATALOG = [
  // strata: un pack mic (12 GiB card) si unul mare (24 GiB card)
  catEntry({ id: 'f-strata-small', engine: 'strata', label: 'Small pack', sizeBytes: 11000000000, minVramMiB: 12288, minRamMiB: 16384, source: { kind: 'strata', family: 'fx', model: 'SQ-1' } }),
  catEntry({ id: 'f-strata-big', engine: 'strata', label: 'Big pack', sizeBytes: 24000000000, minVramMiB: 24576, minRamMiB: 32768, source: { kind: 'strata', family: 'fx', model: 'SQ-2' } }),
  // ollama: un model mediu si unul mic
  catEntry({ id: 'f-ollama-medium', label: 'Medium', sizeBytes: 6000000000, minVramMiB: 6000, minRamMiB: 6000 }),
  catEntry({ id: 'f-ollama-small', label: 'Small', sizeBytes: 2500000000, minVramMiB: 2500, minRamMiB: 2500 }),
  // llamacpp: un GGUF mediu si unul mic
  catEntry({ id: 'f-llama-medium', engine: 'llamacpp', label: 'Med GGUF', sizeBytes: 8000000000, minVramMiB: 9000, minRamMiB: 9000, source: { kind: 'hf', repo: 'fx/repo', file: 'fx.gguf', sha256: 'a'.repeat(64) } }),
  catEntry({ id: 'f-llama-small', engine: 'llamacpp', label: 'Small GGUF', sizeBytes: 2000000000, minVramMiB: 2000, minRamMiB: 2000, source: { kind: 'hf', repo: 'fx/repo', file: 'fx2.gguf', sha256: 'b'.repeat(64) } }),
  // basalt: un pack care intra doar pe 32 GiB
  catEntry({ id: 'f-basalt-big', engine: 'basalt', label: 'Basalt pack', sizeBytes: 25000000000, minVramMiB: 24576, minRamMiB: 24576, source: { kind: 'hf', repo: 'fx/basalt', file: 'fx.basalt', sha256: 'c'.repeat(64) } }),
  // vllm: niciodata recomandat automat, dar prezent in catalog
  catEntry({ id: 'f-vllm-big', engine: 'vllm', label: 'vLLM model', sizeBytes: 30000000000, minVramMiB: 24576, minRamMiB: 24576, source: { kind: 'hf', repo: 'fx/vllm', file: 'fx3.gguf', sha256: 'd'.repeat(64) } }),
]

/** HardwareReport-ul masinii de test: RTX 3060, 12 GiB, compute 8.6. */
const HW_RTX3060 = hw({ totalRamMiB: 32768, glibc: '2.35', gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060', vramMiB: 12288, driver: '620.85.02', computeCap: '8.6' }] })
/** Blackwell 32 GiB, driver 580+, glibc 2.39: Basalt supportat. */
const HW_BLACKWELL = hw({ totalRamMiB: 65536, glibc: '2.39', gpus: [{ vendor: 'nvidia', name: 'NVIDIA RTX 5090', vramMiB: 32768, driver: '580.65.02', computeCap: '12.0' }] })
/** Apple Silicon 16 GiB unificati. */
const HW_APPLE16 = hw({ platform: 'darwin', arch: 'arm64', totalRamMiB: 16384, unifiedMiB: 16384, gpus: [{ vendor: 'apple', name: 'Apple Silicon', vramMiB: 0 }] })
/** CPU-only 16 GiB. */
const HW_CPU16 = hw({})
/** CPU-only 8 GiB. */
const HW_CPU8 = hw({ totalRamMiB: 8192 })

function engineStatus(id, overrides = {}) {
  return { id, installed: 'none', running: false, supported: true, ...overrides }
}

/* ================= S1: parseNvidiaSmi ================= */

await check('S1: the verified nvidia-smi line parses into a full GpuInfo', () => {
  // linia verificata live pe masina ownerului (plan §0.1)
  const gpus = parseNvidiaSmi('NVIDIA GeForce RTX 3060, 12288, 620.85.02, 8.6\n')
  assert.equal(gpus.length, 1)
  assert.deepStrictEqual(gpus[0], {
    vendor: 'nvidia',
    name: 'NVIDIA GeForce RTX 3060',
    vramMiB: 12288,
    driver: '620.85.02',
    computeCap: '8.6',
  })
})

await check('S1: two GPUs on two lines parse into two entries', () => {
  const gpus = parseNvidiaSmi('NVIDIA GeForce RTX 3060, 12288, 620.85.02, 8.6\nNVIDIA GeForce RTX 3090, 24576, 620.85.02, 8.6\n')
  assert.equal(gpus.length, 2)
  assert.equal(gpus[1].vramMiB, 24576)
  assert.equal(gpus[1].name, 'NVIDIA GeForce RTX 3090')
})

await check('S1: garbage lines are skipped, never guessed (positive control)', () => {
  // aceeasi functie intoarce [] pe garbage: verificarea nu e vida, pentru ca
  // intrarea buna de mai sus intoarce o ingressie completa
  assert.deepStrictEqual(parseNvidiaSmi(''), [])
  assert.deepStrictEqual(parseNvidiaSmi('hello world'), [])
  assert.deepStrictEqual(parseNvidiaSmi('only,one'), [])
  assert.deepStrictEqual(parseNvidiaSmi('NVIDIA X, not-a-number, 1.0, 8.6'), [])
  assert.deepStrictEqual(parseNvidiaSmi('NVIDIA X, -5, 1.0, 8.6'), [])
  assert.deepStrictEqual(parseNvidiaSmi('\n\n  \n'), [])
})

await check('S1: N/A fields become absent, and the query carries compute_cap', () => {
  const gpus = parseNvidiaSmi('NVIDIA X, 1000, N/A, N/A')
  assert.equal(gpus.length, 1)
  assert.equal(gpus[0].vramMiB, 1000)
  assert.ok(!('driver' in gpus[0]))
  assert.ok(!('computeCap' in gpus[0]))
  // randul 17 cere compute_cap in interogare (plan §0.1)
  assert.ok(NVIDIA_SMI_QUERY.includes('compute_cap'), `the query must ask for compute_cap: ${NVIDIA_SMI_QUERY}`)
})

/* ================= S2: macOS / glibc / rocm parsers ================= */

await check('S2: sysctl hw.memsize and brand_string parse', () => {
  assert.equal(parseSysctlMemSize('17179869184\n'), 17179869184)
  assert.equal(parseSysctlMemSize(' 8589934592 '), 8589934592)
  assert.equal(parseSysctlBrand(' Apple M3 Max \n'), 'Apple M3 Max')
})

await check('S2: missing sysctl fields give null/empty, not a throw', () => {
  assert.equal(parseSysctlMemSize(''), null)
  assert.equal(parseSysctlMemSize('abc'), null)
  assert.equal(parseSysctlMemSize('-1'), null)
  assert.equal(parseSysctlBrand(''), '')
  assert.equal(parseSysctlBrand('   \n'), '')
})

await check('S2: glibc comes from the process.report header, missing -> undefined', () => {
  assert.equal(glibcVersionFromReport({ glibcVersionRuntime: '2.35' }), '2.35')
  assert.equal(glibcVersionFromReport({ glibcVersionRuntime: '2.39' }), '2.39')
  assert.equal(glibcVersionFromReport({}), undefined)
  assert.equal(glibcVersionFromReport({ glibcVersionRuntime: '' }), undefined)
  assert.equal(glibcVersionFromReport({ glibcVersionRuntime: 42 }), undefined)
  assert.equal(glibcVersionFromReport(null), undefined)
  assert.equal(glibcVersionFromReport(undefined), undefined)
})

await check('S2: rocm-smi JSON in the vendor shape parses; product name and notes follow', () => {
  // forma verificata impotriva sursei tool-ului vendor (rocm-smi 7.2.1,
  // /usr/libexec/rocm_smi/rocm_smi.py): card<N> + 'VRAM Total Memory (B)'
  // + 'Card Series' (numele de piata), vezi hardware.ts parseRocmSmiJson
  const ok = parseRocmSmiJson('{"card0":{"VRAM Total Memory (B)":"17179869184","VRAM Total Used Memory (B)":"0","Card Series":"AMD Radeon RX 7900 XTX","Card Model":"0x744c","Card Vendor":"Advanced Micro Devices, Inc. [AMD/ATI]"}}')
  assert.equal(ok.gpus.length, 1)
  assert.equal(ok.gpus[0].vendor, 'amd')
  assert.equal(ok.gpus[0].name, 'AMD Radeon RX 7900 XTX')
  assert.equal(ok.gpus[0].vramMiB, 16384)
  assert.deepStrictEqual(ok.notes, [])
  // nume de produs care nu se citeste (lipsa / 'N/A'): numele = cheia cardului + nota
  const noName = parseRocmSmiJson('{"card0":{"VRAM Total Memory (B)":"17179869184"}}')
  assert.equal(noName.gpus[0].name, 'card0')
  assert.ok(noName.notes.some((n) => n.includes('product name')))
  const naName = parseRocmSmiJson('{"card0":{"VRAM Total Memory (B)":"17179869184","Card Series":"N/A"}}')
  assert.equal(naName.gpus[0].name, 'card0')
  assert.ok(naName.notes.some((n) => n.includes('product name')))
  // forma neinteleasa: note, nu aruncare
  const badJson = parseRocmSmiJson('not json')
  assert.deepStrictEqual(badJson.gpus, [])
  assert.ok(badJson.notes.length > 0)
  const badShape = parseRocmSmiJson('["card0"]')
  assert.deepStrictEqual(badShape.gpus, [])
  assert.ok(badShape.notes.length > 0)
  // camp lipsa: GPU listat cu vramMiB 0 (plan §3), tot fara aruncare
  const missing = parseRocmSmiJson('{"card0":{"VRAM Total Used Memory (B)":"0"}}')
  assert.equal(missing.gpus.length, 1)
  assert.equal(missing.gpus[0].vramMiB, 0)
})

/* ================= S3: recommend ================= */

await check('S3: support predicates parse compute cap, driver and glibc', () => {
  assert.equal(parseComputeCap('8.6'), 8.6)
  assert.equal(parseComputeCap('12.0'), 12)
  assert.equal(parseComputeCap(''), null)
  assert.equal(parseComputeCap('abc'), null)
  assert.equal(parseComputeCap(undefined), null)
  assert.equal(parseDriverMajor('620.85.02'), 620)
  assert.equal(parseDriverMajor('580'), 580)
  assert.equal(parseDriverMajor('N/A'), null)
  assert.equal(parseDriverMajor(undefined), null)
  assert.equal(glibcAtLeast('2.38', 2, 38), true)
  assert.equal(glibcAtLeast('2.35', 2, 38), false)
  assert.equal(glibcAtLeast('2.40', 2, 38), true)
  assert.equal(glibcAtLeast('3.1', 2, 38), true)
  assert.equal(glibcAtLeast('1.9', 2, 38), false)
  assert.equal(glibcAtLeast(undefined, 2, 38), false)
})

await check('S3: budget rules - largest single GPU, Apple 70%, else 60% of RAM', () => {
  const twoGpus = hw({ gpus: [
    { vendor: 'nvidia', name: 'a', vramMiB: 8192, computeCap: '8.6' },
    { vendor: 'nvidia', name: 'b', vramMiB: 12288, computeCap: '8.6' },
  ] })
  // plan §8: "the largest single VRAM is the budget", nu suma
  assert.deepStrictEqual(hardwareBudget(twoGpus), { fit: 'gpu', miB: 12288, label: 'VRAM' })
  assert.deepStrictEqual(hardwareBudget(HW_APPLE16), { fit: 'unified', miB: Math.floor(16384 * 0.7), label: 'unified memory' })
  assert.deepStrictEqual(hardwareBudget(HW_CPU16), { fit: 'cpu', miB: Math.floor(16384 * 0.6), label: 'RAM' })
  // un GPU cu vramMiB 0 (Apple) nu e buget de GPU
  assert.equal(hardwareBudget(HW_APPLE16).fit, 'unified')
})

await check('S3: 12 GiB NVIDIA (RTX 3060): strata first, then ollama, then llamacpp', () => {
  const recs = recommend({ hardware: HW_RTX3060, engines: [], catalog: FX_CATALOG })
  assert.equal(recs.length, 3)
  assert.deepStrictEqual(recs.map((r) => r.engine), ['strata', 'ollama', 'llamacpp'])
  // cel mai mare model care intra in 12288 MiB: pack-ul mic (12288 <= 12288)
  assert.equal(recs[0].model.id, 'f-strata-small')
  assert.equal(recs[0].fit, 'gpu')
  assert.equal(recs[0].spareMiB, 0)
  // row 71 (owner rule 2026-12-16): RTX 30 -> Strata, cu why-ul owner-ului
  assert.equal(recs[0].why, 'Strata is the fastest engine for RTX 30 cards')
  assert.equal(recs[1].model.id, 'f-ollama-medium') // 6000 <= 12288, cel mai mare
  assert.equal(recs[1].spareMiB, 12288 - 6000)
  assert.equal(recs[2].model.id, 'f-llama-medium') // 9000 <= 12288, cel mai mare llamacpp
  // decizia 1.9: reason-ul arata de cat lemis bugetului
  assert.ok(recs[0].reason.includes('12 GiB VRAM'), recs[0].reason)
  assert.ok(recs[1].reason.includes('6.1 GiB'), recs[1].reason) // 6288 MiB spare
  // Basalt niciodata pe compute 8.6; vllm niciodata recomandat
  assert.ok(!recs.some((r) => r.engine === 'basalt'))
  assert.ok(!recs.some((r) => r.engine === 'vllm'))
})

await check('S3: 32 GiB Blackwell (driver 580+, glibc 2.39): basalt first (row 71), then strata, then ollama', () => {
  // row 71 (owner rule 2026-12-16): "NVIDIA RTX 50 series (Blackwell,
  // compute 12.x) -> Basalt as the first choice (Strata second)"
  const recs = recommend({ hardware: HW_BLACKWELL, engines: [], catalog: FX_CATALOG })
  assert.deepStrictEqual(recs.map((r) => r.engine), ['basalt', 'strata', 'ollama'])
  assert.equal(recs[0].model.id, 'f-basalt-big') // 24576 <= 32768
  assert.equal(recs[1].model.id, 'f-strata-big') // 24576 <= 32768
  assert.equal(recs[2].model.id, 'f-ollama-medium')
  assert.equal(recs[0].why, 'Basalt is the first choice for RTX 50 (Blackwell) cards')
  // Strata pe Blackwell nu prinde regula RTX 30 (numele e RTX 5090)
  assert.equal(recs[1].why, undefined)
  assert.ok(!recs.some((r) => r.engine === 'vllm'))
})

await check('S3: Basalt never on non-Blackwell, old driver or glibc < 2.38', () => {
  // non-Blackwell
  assert.equal(isBasaltSupported(HW_RTX3060), false)
  assert.equal(unsupportedReasonFor('basalt', HW_RTX3060), 'Basalt needs an NVIDIA Blackwell GPU (compute 12.x)')
  // Blackwell dar driver 570
  const oldDriver = hw({ glibc: '2.39', gpus: [{ vendor: 'nvidia', name: 'RTX 5090', vramMiB: 32768, driver: '570.86.02', computeCap: '12.0' }] })
  assert.equal(isBasaltSupported(oldDriver), false)
  assert.equal(unsupportedReasonFor('basalt', oldDriver), 'Basalt needs an NVIDIA driver 580 or newer')
  // Blackwell dar glibc 2.35 pe linux
  const oldGlibc = hw({ glibc: '2.35', gpus: [{ vendor: 'nvidia', name: 'RTX 5090', vramMiB: 32768, driver: '580.65.02', computeCap: '12.0' }] })
  assert.equal(isBasaltSupported(oldGlibc), false)
  assert.equal(unsupportedReasonFor('basalt', oldGlibc), 'Basalt needs glibc 2.38 on Linux')
  // Blackwell pe Windows: glibc nu conta
  const win = hw({ platform: 'win32', arch: 'x64', gpus: [{ vendor: 'nvidia', name: 'RTX 5090', vramMiB: 32768, driver: '580.65.02', computeCap: '12.0' }] })
  assert.equal(isBasaltSupported(win), true)
  // recommend pe Blackwell+glibc veche: basalt lipsesc din recomandari
  const recs = recommend({ hardware: oldGlibc, engines: [], catalog: FX_CATALOG })
  assert.ok(!recs.some((r) => r.engine === 'basalt'))
})

await check('S3: Apple Silicon 16 GiB: unified budget, strata packs do not fit, ollama first', () => {
  const recs = recommend({ hardware: HW_APPLE16, engines: [], catalog: FX_CATALOG })
  // buget unificat 11468: f-strata-small cere 16384 minRam -> strata picata
  assert.deepStrictEqual(recs.map((r) => r.engine), ['ollama', 'llamacpp'])
  assert.equal(recs[0].fit, 'unified')
  assert.equal(recs[0].model.id, 'f-ollama-medium') // 6000 <= 11468, cel mai mare ollama
  assert.equal(recs[1].model.id, 'f-llama-medium') // 9000 <= 11468, cel mai mare
  assert.equal(isStrataSupported(HW_APPLE16), true) // Apple Silicon e suportat, doar pack-urile nu intra
})

await check('S3: CPU 16 GiB: cpu budget, strata and basalt not candidates', () => {
  const recs = recommend({ hardware: HW_CPU16, engines: [], catalog: FX_CATALOG })
  assert.deepStrictEqual(recs.map((r) => r.engine), ['ollama', 'llamacpp'])
  assert.equal(recs[0].fit, 'cpu')
  assert.equal(recs[0].model.id, 'f-ollama-medium') // 6000 <= 9830
  assert.equal(recs[0].spareMiB, Math.floor(16384 * 0.6) - 6000)
  assert.equal(recs[1].model.id, 'f-llama-medium') // 9000 <= 9830
  assert.equal(isStrataSupported(HW_CPU16), false)
  assert.equal(isBasaltSupported(HW_CPU16), false)
})

await check('S3: CPU 8 GiB: only the small models fit', () => {
  const recs = recommend({ hardware: HW_CPU8, engines: [], catalog: FX_CATALOG })
  assert.deepStrictEqual(recs.map((r) => r.engine), ['ollama', 'llamacpp'])
  assert.equal(recs[0].model.id, 'f-ollama-small') // 2500 <= 4915; medium 6000 nu intra
  assert.equal(recs[1].model.id, 'f-llama-small') // 2000 <= 4915; medium 9000 nu intra
})

await check('S3: an engine already running jumps the order', () => {
  // CPU 16 GiB: normal ollama > llamacpp; cu llamacpp pornit, el first
  const engines = [engineStatus('ollama'), engineStatus('llamacpp', { running: true, installed: 'system' })]
  const recs = recommend({ hardware: HW_CPU16, engines, catalog: FX_CATALOG })
  assert.deepStrictEqual(recs.map((r) => r.engine), ['llamacpp', 'ollama'])
  // un motor pornit fara model care intra nu urca
  const enginesNoFit = [engineStatus('llamacpp', { running: true }), engineStatus('ollama')]
  const small = FX_CATALOG.filter((m) => m.engine !== 'llamacpp')
  const recs2 = recommend({ hardware: HW_CPU8, engines: enginesNoFit, catalog: small })
  assert.deepStrictEqual(recs2.map((r) => r.engine), ['ollama'])
})

await check('S3: at most 3 recommendations, each with spareMiB and reason', () => {
  const catalog = [...FX_CATALOG]
  const recs = recommend({ hardware: HW_BLACKWELL, engines: [], catalog })
  assert.ok(recs.length <= 3)
  for (const r of recs) {
    assert.equal(typeof r.spareMiB, 'number')
    assert.ok(r.spareMiB >= 0)
    assert.ok(typeof r.reason === 'string' && r.reason.length > 0)
    assert.ok(['gpu', 'unified', 'cpu'].includes(r.fit))
  }
})

await check('S3: vllm is never recommended, even where it is supported', () => {
  // HW_BLACKWELL e linux + nvidia: vllm suportat (manager only) dar niciodata in recomandari
  assert.equal(isVllmSupported(HW_BLACKWELL), true)
  assert.equal(isVllmSupported(HW_CPU16), false)
  assert.equal(isVllmSupported(hw({ platform: 'darwin', arch: 'arm64', unifiedMiB: 16384 })), false)
  for (const hardwareFixture of [HW_RTX3060, HW_BLACKWELL, HW_APPLE16, HW_CPU16, HW_CPU8]) {
    const recs = recommend({ hardware: hardwareFixture, engines: [], catalog: FX_CATALOG })
    assert.ok(!recs.some((r) => r.engine === 'vllm'))
  }
})

await check('S3: an AMD GPU is a strata candidate and a GPU budget', () => {
  const amd = hw({ gpus: [{ vendor: 'amd', name: 'AMD Radeon RX 9070', vramMiB: 16384 }] })
  assert.equal(isStrataSupported(amd), true)
  assert.equal(hardwareBudget(amd).fit, 'gpu')
  assert.equal(hardwareBudget(amd).miB, 16384)
  const recs = recommend({ hardware: amd, engines: [], catalog: FX_CATALOG })
  assert.equal(recs[0].engine, 'strata')
  assert.equal(recs[0].model.id, 'f-strata-small') // 12288 <= 16384; big 24576 nu intra
})

await check('S3 (review F1): shipped catalog - a Strata pack needs its documented RAM beside the GPU', () => {
  // the shipped catalog, not fixtures: Hy4-Flash SQ-64 is "64 GiB RAM + 8 GiB card";
  // by VRAM alone it was the top pick on every RTX card (62 GB, the largest that "fit")
  const catalog = loadCatalog()
  const rtx3060ram16 = { ...HW_RTX3060, totalRamMiB: 16384 }
  for (const h of [HW_RTX3060, rtx3060ram16]) {
    const recs = recommend({ hardware: h, engines: [], catalog })
    assert.equal(recs[0].engine, 'strata')
    // row 71: an RTX 30 card gets Strata's Qwen3.6 pack when its 32 GB RAM
    // figure is met, otherwise "SQ-10 for 12 GiB" (Strata README); never SQ-64
    const want = h.totalRamMiB >= 32768 ? 'strata-qwen3.6-35b-a3b-ud-q4-k-xl' : 'strata-inkling-2-mini-sq-10'
    assert.equal(recs[0].model.id, want)
  }
  const rtx4060 = hw({ gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4060', vramMiB: 8192, driver: '620.85.02', computeCap: '8.9' }] })
  const recs8 = recommend({ hardware: rtx4060, engines: [], catalog })
  assert.ok(!recs8.some((r) => r.engine === 'strata'), JSON.stringify(recs8.map((r) => r.model.id)))
  // positive control: the same 8 GiB card with 64 GiB RAM is what SQ-64 is made for
  const rtx4060ram64 = { ...rtx4060, totalRamMiB: 65536 }
  const recs64 = recommend({ hardware: rtx4060ram64, engines: [], catalog })
  assert.equal(recs64[0].model.id, 'strata-hy4-flash-sq-64')
})

await check('S3: AMD Strata support follows the README card list (positive and negative controls)', () => {
  const amdHw = (name) => hw({ gpus: [{ vendor: 'amd', name, vramMiB: 16384 }] })
  // pozitive: fiecare intrare non-experimentala din tabelul de hardware Strata
  // (README.md:173, :177) + varianta numele cu XT/XTX/GRE
  for (const name of [
    'AMD Radeon RX 7700', 'AMD Radeon RX 7800 XT', 'AMD Radeon RX 7900 XTX', 'AMD Radeon RX 7900 GRE',
    'AMD Radeon RX 9060 XT', 'AMD Radeon RX 9070', 'AMD Radeon AI PRO R9700',
    'AMD Ryzen AI Max+ 395', 'AMD Strix Halo',
  ]) {
    assert.equal(isAmdStrataCard(name), true, name)
    assert.equal(isStrataSupported(amdHw(name)), true, name)
  }
  // negative: RX 6800/6900 (experimentale), nume necunoscute, varianta S in afara listei
  for (const name of [
    'AMD Radeon RX 6800', 'AMD Radeon RX 6900 XT', 'AMD Radeon RX 6600', 'AMD Radeon RX 7700S', 'Some Unknown Card',
  ]) {
    assert.equal(isAmdStrataCard(name), false, name)
    assert.equal(isStrataSupported(amdHw(name)), false, name)
  }
  // nume pe care rocm-smi nu l-a putut citi (cheia cardului): nu e suportat
  assert.equal(isStrataSupported(amdHw('card0')), false)
  assert.equal(isStrataSupported(amdHw('N/A')), false)
  // motivul in engleza numeste lista (decizia architectului, QUESTIONS.md)
  const r6900 = unsupportedReasonFor('strata', amdHw('AMD Radeon RX 6900 XT'))
  assert.match(r6900, /RX 7700\/7800\/7900/)
  assert.match(r6900, /RX 9060\/9070/)
  assert.match(r6900, /AI PRO R9700/)
  assert.match(r6900, /Ryzen AI Max/)
  assert.match(r6900, /experimental/)
  assert.match(r6900, /RX 6900 XT/)
  const rUnknown = unsupportedReasonFor('strata', amdHw('AMD Radeon RX 6600'))
  for (const fragment of ['RX 7700/7800/7900', 'RX 9060/9070', 'AI PRO R9700', 'Ryzen AI Max']) {
    assert.ok(rUnknown.includes(fragment), `reason must name the list: ${rUnknown}`)
  }
  assert.doesNotMatch(rUnknown, /experimental/)
  const rUnreadable = unsupportedReasonFor('strata', amdHw('card0'))
  assert.match(rUnreadable, /product name/)
  assert.match(rUnreadable, /RX 7700/)
  // fara GPU AMD deloc: motivul generic ramane (il pin-uuit testul de detectie)
  assert.match(unsupportedReasonFor('strata', HW_CPU16), /Strata needs/)
  assert.equal(unsupportedReasonFor('strata', amdHw('AMD Radeon RX 7900 XTX')), undefined)
})

/* ================= S4: validateCatalog ================= */

await check('S4: the shipped catalog.json validates with zero errors', () => {
  const raw = JSON.parse(readFileSync(join(scriptDir, '../src/main/domains/setup/internal/catalog.json'), 'utf8'))
  const errors = validateCatalog(raw)
  assert.deepStrictEqual(errors, [])
  // loadCatalog (importul impachetat) valideaza la randul lui si intoarce intrarile
  const loaded = loadCatalog()
  assert.ok(Array.isArray(loaded) && loaded.length > 0)
  assert.deepStrictEqual(loaded.map((m) => m.id).sort(), raw.map((m) => m.id).sort())
})

await check('S4: the shipped catalog carries every engine the row serves, with live-source fields', () => {
  const raw = JSON.parse(readFileSync(join(scriptDir, '../src/main/domains/setup/internal/catalog.json'), 'utf8'))
  const engines = new Set(raw.map((m) => m.engine))
  for (const e of ['ollama', 'llamacpp', 'strata', 'basalt']) {
    assert.ok(engines.has(e), `the catalog has no ${e} entry`)
  }
  const ids = new Set()
  for (const m of raw) {
    assert.ok(!ids.has(m.id), `duplicate id ${m.id}`)
    ids.add(m.id)
    // randul 17: fiecare intrare poarta sourceUrl + checkedAt
    assert.ok(/^https:\/\//.test(m.sourceUrl), `${m.id}: sourceUrl must be https`)
    assert.match(m.checkedAt, /^\d{4}-\d{2}-\d{2}$/, `${m.id}: checkedAt must be an ISO date`)
    assert.ok(Number.isFinite(Date.parse(`${m.checkedAt}T00:00:00Z`)), `${m.id}: checkedAt is not a real date`)
    if (m.source.kind === 'hf') {
      assert.match(m.source.sha256, /^[0-9a-f]{64}$/, `${m.id}: hf sha256 must be 64 hex`)
    }
    if (m.source.kind === 'ollama') {
      assert.ok(m.source.tag && m.source.tag.includes(':'), `${m.id}: ollama tag`)
    }
    if (m.source.kind === 'strata') {
      assert.ok(m.source.family && m.source.model, `${m.id}: strata family + model`)
    }
    assert.ok(m.sizeBytes > 0, `${m.id}: positive size`)
  }
})

await check('S4: a valid single-entry fixture passes (positive control)', () => {
  assert.deepStrictEqual(validateCatalog([catEntry()]), [])
  assert.deepStrictEqual(validateCatalog([]), [])
})

await check('S4: negative controls - every broken shape is refused', () => {
  // hf fara sha256
  const noSha = catEntry({ engine: 'llamacpp', source: { kind: 'hf', repo: 'a/b', file: 'x.gguf' } })
  assert.ok(validateCatalog([noSha]).some((e) => /sha256/.test(e)), 'missing sha256 must be refused')
  // hf cu sha256 de 63 de caractere
  const shortSha = catEntry({ engine: 'llamacpp', source: { kind: 'hf', repo: 'a/b', file: 'x.gguf', sha256: 'a'.repeat(63) } })
  assert.ok(validateCatalog([shortSha]).some((e) => /sha256/.test(e)))
  // size negativ
  assert.ok(validateCatalog([catEntry({ sizeBytes: -1 })]).some((e) => /sizeBytes/.test(e)))
  // size zero
  assert.ok(validateCatalog([catEntry({ sizeBytes: 0 })]).some((e) => /sizeBytes/.test(e)))
  // strata fara model
  const noModel = catEntry({ engine: 'strata', source: { kind: 'strata', family: 'qwen' } })
  assert.ok(validateCatalog([noModel]).some((e) => /model/.test(e)))
  // ollama fara tag
  const noTag = catEntry({ source: { kind: 'ollama' } })
  assert.ok(validateCatalog([noTag]).some((e) => /tag/.test(e)))
  // engine necunoscut
  assert.ok(validateCatalog([catEntry({ engine: 'lmstudio' })]).some((e) => /engine/.test(e)))
  // engine ollama cu sursa hf (kind incompatibil)
  const wrongKind = catEntry({ source: { kind: 'hf', repo: 'a/b', file: 'x', sha256: 'a'.repeat(64) } })
  assert.ok(validateCatalog([wrongKind]).some((e) => /source/.test(e)))
  // id duplicat
  const dup = validateCatalog([catEntry({ id: 'x' }), catEntry({ id: 'x' })])
  assert.ok(dup.some((e) => /duplicate/.test(e)))
  // checkedAt care nu e data reala
  assert.ok(validateCatalog([catEntry({ checkedAt: '2026-13-45' })]).some((e) => /checkedAt/.test(e)))
  // sourceUrl nehttps
  assert.ok(validateCatalog([catEntry({ sourceUrl: 'http://example.invalid' })]).some((e) => /sourceUrl/.test(e)))
  // catalog care nu e array
  assert.ok(validateCatalog({ models: [] }).length > 0)
  // intrare care nu e obiect
  assert.ok(validateCatalog(['nope']).some((e) => /not an object/.test(e)))
})

/* ================= S9: settings ================= */

await check('S9: normalizeSettings defaults for the four new fields', () => {
  const s = normalizeSettings(null)
  assert.equal(s.setupDismissed, false)
  assert.equal(s.modelsDir, null)
  assert.equal(s.keepEnginesRunning, false)
  assert.equal(s.hfToken, '')
  // default-urile declarate coincid cu normalizarea
  assert.equal(DEFAULT_SETTINGS.setupDismissed, false)
  assert.equal(DEFAULT_SETTINGS.modelsDir, null)
  assert.equal(DEFAULT_SETTINGS.keepEnginesRunning, false)
  assert.equal(DEFAULT_SETTINGS.hfToken, '')
})

await check('S9: modelsDir is accepted only as an absolute path', () => {
  assert.equal(normalizeSettings({ modelsDir: '/home/x/models' }).modelsDir, '/home/x/models')
  assert.equal(normalizeSettings({ modelsDir: '  /home/x/models  ' }).modelsDir, '/home/x/models')
  assert.equal(normalizeSettings({ modelsDir: 'C:\\Users\\x\\models' }).modelsDir, 'C:\\Users\\x\\models')
  assert.equal(normalizeSettings({ modelsDir: '\\\\server\\share' }).modelsDir, '\\\\server\\share')
  // relative / goale / non-string -> null (= <userData>/models)
  assert.equal(normalizeSettings({ modelsDir: 'models' }).modelsDir, null)
  assert.equal(normalizeSettings({ modelsDir: './models' }).modelsDir, null)
  assert.equal(normalizeSettings({ modelsDir: '' }).modelsDir, null)
  assert.equal(normalizeSettings({ modelsDir: 42 }).modelsDir, null)
  assert.equal(normalizeSettings({ modelsDir: null }).modelsDir, null)
})

await check('S9: booleans are granular, hfToken is trimmed and capped', () => {
  assert.equal(normalizeSettings({ setupDismissed: true }).setupDismissed, true)
  assert.equal(normalizeSettings({ setupDismissed: 'yes' }).setupDismissed, false)
  assert.equal(normalizeSettings({ keepEnginesRunning: true }).keepEnginesRunning, true)
  assert.equal(normalizeSettings({ keepEnginesRunning: 1 }).keepEnginesRunning, false)
  assert.equal(normalizeSettings({ hfToken: '  hf_abc  ' }).hfToken, 'hf_abc')
  assert.equal(normalizeSettings({ hfToken: 'x'.repeat(400) }).hfToken.length, 300)
  assert.equal(normalizeSettings({ hfToken: 42 }).hfToken, '')
})

await check('S9: round-trip stability of the whole settings object', () => {
  const once = normalizeSettings({
    setupDismissed: true,
    modelsDir: '/tmp/purr-models',
    keepEnginesRunning: true,
    hfToken: 'tok',
    endpoints: [{ kind: 'ollama', baseUrl: 'http://localhost:11434' }],
  })
  const twice = normalizeSettings(once)
  assert.deepStrictEqual(twice, once)
})

/* ================= engine detection (extra, dincolo de S1-S4) ================= */

const tempRoot = mkdtempSync(join(tmpdir(), 'purr-test-setup-'))

function makeBin(dir, name, executable = true) {
  mkdirSync(dir, { recursive: true })
  const p = join(dir, name)
  writeFileSync(p, '#!/bin/sh\nexit 0\n')
  if (executable) chmodSync(p, 0o755)
  return p
}

await check('detection: findInPath finds executables and refuses non-executables (positive control)', () => {
  const binDir = join(tempRoot, 'pathbin')
  const bin = makeBin(binDir, 'ollama')
  const found = findInPath('ollama', binDir, 'linux')
  assert.equal(found, bin)
  // acelasi fisier fara bitul de executie nu e gasit: verificarea nu e vida
  const nonExecDir = join(tempRoot, 'pathbin2')
  makeBin(nonExecDir, 'ollama', false)
  assert.equal(findInPath('ollama', nonExecDir, 'linux'), null)
  assert.equal(findInPath('ollama', binDir, 'linux'), bin)
  assert.equal(findInPath('no-such-bin', binDir, 'linux'), null)
  assert.equal(isExecutableFile(join(tempRoot, 'nowhere'), 'linux'), false)
})

await check('detection (review F2): Windows PATH is split on ;', () => {
  const dirA = join(tempRoot, 'winA')
  const dirB = join(tempRoot, 'winB')
  mkdirSync(dirA, { recursive: true })
  const exe = makeBin(dirB, 'ollama.exe')
  assert.equal(findInPath('ollama.exe', `${dirA};${dirB}`, 'win32'), exe)
  // linux keeps ':' (positive control: the same list joined with ':' is found there)
  assert.equal(findInPath('ollama.exe', `${dirA}:${dirB}`, 'linux'), exe)
})

await check('detection (review F3): a basalt on PATH is a system install; the purr folder keeps bin/basalt', async () => {
  const sys = join(tempRoot, 'basaltpath')
  const bin = makeBin(sys, 'basalt')
  const statuses = await detectEngines({
    platform: 'linux',
    enginesDir: join(tempRoot, 'empty-engines-f3'),
    hardware: HW_CPU16,
    pathEnv: sys,
    homeDir: join(tempRoot, 'emptyhome'),
    probePort: async () => null,
  })
  const basalt = statuses.find((s) => s.id === 'basalt')
  assert.equal(basalt.installed, 'system')
  assert.equal(basalt.binary, bin)
  // positive control: the purr layout <engines>/basalt/<v>/bin/basalt still counts as purr
  const enginesDir = join(tempRoot, 'engines-f3')
  const purrBin = makeBin(join(enginesDir, 'basalt', '0.7.3', 'bin'), 'basalt')
  const purr = await detectEngines({
    platform: 'linux', enginesDir, hardware: HW_CPU16, pathEnv: '', homeDir: join(tempRoot, 'emptyhome'), probePort: async () => null,
  })
  const pb = purr.find((s) => s.id === 'basalt')
  assert.equal(pb.installed, 'purr')
  assert.equal(pb.binary, purrBin)
  assert.equal(pb.version, '0.7.3')
})

await check('detection: a purr engine folder is found with its version', async () => {
  const enginesDir = join(tempRoot, 'userData', 'engines')
  const bin = makeBin(join(enginesDir, 'ollama', '0.1.2'), 'ollama')
  const statuses = await detectEngines({
    platform: 'linux',
    enginesDir,
    hardware: HW_CPU16,
    pathEnv: '',
    homeDir: join(tempRoot, 'emptyhome'),
    probePort: async () => null,
  })
  const ollama = statuses.find((s) => s.id === 'ollama')
  assert.equal(ollama.installed, 'purr')
  assert.equal(ollama.version, '0.1.2')
  assert.equal(ollama.binary, bin)
  assert.equal(statuses.length, ENGINE_IDS.length)
  assert.deepStrictEqual(statuses.map((s) => s.id), ['ollama', 'llamacpp', 'strata', 'basalt', 'vllm'])
})

await check('detection: a purr folder without an executable binary is not a purr install (positive control)', async () => {
  const enginesDir = join(tempRoot, 'userData2', 'engines')
  makeBin(join(enginesDir, 'ollama', '0.1.2'), 'ollama', false)
  const statuses = await detectEngines({
    platform: 'linux',
    enginesDir,
    hardware: HW_CPU16,
    pathEnv: '',
    homeDir: join(tempRoot, 'emptyhome'),
    probePort: async () => null,
  })
  assert.equal(statuses.find((s) => s.id === 'ollama').installed, 'none')
})

await check('detection: PATH and documented default locations give system installs', async () => {
  // llama.cpp pe PATH
  const llamaBin = makeBin(join(tempRoot, 'sysbin'), 'llama-server')
  // strata in locatia documentata ~/.local/bin (plan §3)
  const home = join(tempRoot, 'home2')
  const strataBin = makeBin(join(home, '.local', 'bin'), 'strata')
  const statuses = await detectEngines({
    platform: 'linux',
    enginesDir: join(tempRoot, 'empty-engines'),
    hardware: HW_CPU16,
    pathEnv: join(tempRoot, 'sysbin'),
    homeDir: home,
    probePort: async () => null,
  })
  const llama = statuses.find((s) => s.id === 'llamacpp')
  assert.equal(llama.installed, 'system')
  assert.equal(llama.binary, llamaBin)
  const strata = statuses.find((s) => s.id === 'strata')
  assert.equal(strata.installed, 'system')
  assert.equal(strata.binary, strataBin)
  // un motor fara binar ramane 'none'
  assert.equal(statuses.find((s) => s.id === 'vllm').installed, 'none')
})

await check('detection: running state comes from the probed ports (11434 -> ollama, 8080 -> strata WITH the row-34 signal)', async () => {
  const probePort = async (url) => {
    if (url.includes('11434')) return 'ollama'
    if (url.includes('8080')) return 'openai'
    return null
  }
  const statuses = await detectEngines({
    platform: 'linux',
    enginesDir: join(tempRoot, 'empty-engines2'),
    hardware: HW_CPU16,
    pathEnv: '',
    homeDir: join(tempRoot, 'emptyhome'),
    probePort,
    // row 34 (C2): an OpenAI answer on 8080 is no longer enough by itself;
    // the proof (/health with "service": "strata") is injected here so this
    // test keeps pinning the port attribution. The signal itself is tested
    // in the next check, against a fake server.
    probeStrataSignal: async () => true,
  })
  const ollama = statuses.find((s) => s.id === 'ollama')
  const strata = statuses.find((s) => s.id === 'strata')
  assert.equal(ollama.running, true)
  assert.equal(ollama.baseUrl, 'http://127.0.0.1:11434')
  assert.equal(strata.running, true)
  assert.equal(strata.baseUrl, 'http://127.0.0.1:8080')
  assert.equal(statuses.find((s) => s.id === 'vllm').running, false)
  // forma gresita pe un port nu-l atribuie: 'openai' pe 11434 nu e ollama,
  // 'ollama' pe 8080 nu e strata
  const wrong = await detectEngines({
    platform: 'linux',
    enginesDir: join(tempRoot, 'empty-engines3'),
    hardware: HW_CPU16,
    pathEnv: '',
    homeDir: join(tempRoot, 'emptyhome'),
    probePort: async (url) => (url.includes('11434') ? 'openai' : url.includes('8080') ? 'ollama' : null),
  })
  assert.equal(wrong.find((s) => s.id === 'ollama').running, false)
  assert.equal(wrong.find((s) => s.id === 'strata').running, false)
})

/* ============ row 34 (C2): port 8080 counts as Strata only with the signal ============ */

/**
 * Trupul documentat /health Strata (the Strata README,
 * "Hosts, ports, access": inregistrat in fiecare fixture ca serverHealth).
 * `withSignal` adauga (sau lasa afara) campul "service": "strata": singura
 * diferenta dintre cele doua fake-uri este semnalul insusi.
 */
function strataHealthBody(withSignal) {
  const body = {
    status: 'ok',
    max_context: 262144,
    model: 'qwen3.8-flash-next-iq3_s',
    images: true,
    api_key: true,
    image_generation: false,
    loaded: true,
  }
  return withSignal ? { ...body, service: 'strata' } : body
}

await check('row 34 (C2): 8080 counts as Strata only when GET /health proves it ("service": "strata")', async () => {
  // Un fake OpenAI server pe un port efemer, mapat ca 8080 prin override-ul
  // row 39 (onorat DOAR cu PURR_TEST_HIDDEN=1). Sondele DEFAULT ruleaza pe el
  // (nimic injectat): tot drumul C2 - sonda de forma + semnalul /health - e
  // exercitat, doar local.
  const deadPort = await freePort() // nimic nu asculta acolo: sonda pe 11434 ramane offline
  const savedHidden = process.env.PURR_TEST_HIDDEN
  const savedPorts = process.env.PURR_TEST_PROBE_PORTS
  const detectWith = async (health) => {
    const srv = await startFakeServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fx-model', object: 'model' }] }))
        return
      }
      if (req.url === '/health' && health !== null) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(health))
        return
      }
      res.writeHead(404)
      res.end()
    })
    try {
      process.env.PURR_TEST_HIDDEN = '1'
      process.env.PURR_TEST_PROBE_PORTS = `11434=${deadPort},8080=${srv.port}`
      const statuses = await detectEngines({
        platform: 'linux',
        enginesDir: join(tempRoot, 'empty-engines-c2'),
        hardware: HW_CPU16,
        pathEnv: '',
        homeDir: join(tempRoot, 'emptyhome'),
      })
      return { strata: statuses.find((s) => s.id === 'strata'), ollama: statuses.find((s) => s.id === 'ollama'), port: srv.port }
    } finally {
      await srv.close()
      if (savedHidden === undefined) delete process.env.PURR_TEST_HIDDEN
      else process.env.PURR_TEST_HIDDEN = savedHidden
      if (savedPorts === undefined) delete process.env.PURR_TEST_PROBE_PORTS
      else process.env.PURR_TEST_PROBE_PORTS = savedPorts
    }
  }
  // fara semnal (/health 404): un raspuns OpenAI pe port nu e Strata; serverul
  // ramane randul generic "OpenAI-compatible server on :8080" (auto-openai-8080
  // din providers/detect.ts), niciodata motorul strata
  const none = await detectWith(null)
  assert.equal(none.strata.running, false)
  assert.equal(none.strata.baseUrl, undefined)
  // control negativ: /health raspunde, dar cu numele de service din fixture-ul
  // proxy-ului retras (the Strata docs fixtures/
  // sampling-proxy-health.json), nu "strata"
  const proxy = await detectWith({ ok: true, service: 'qwen-sampling-normalizer' })
  assert.equal(proxy.strata.running, false)
  // control pozitiv: trupul documentat /health Strata dovedeste identitatea
  const proven = await detectWith(strataHealthBody(true))
  assert.equal(proven.strata.running, true)
  assert.equal(proven.strata.baseUrl, `http://127.0.0.1:${proven.port}`)
  // si acelasi trup fara campul semnal e tot caz negativ (semnalul e campul, nu /health)
  const noField = await detectWith(strataHealthBody(false))
  assert.equal(noField.strata.running, false)
  // portul ollama a ramas offline in toate rularile (mapping-ul l-a mutat pe
  // un port mort: nimic nu i-a fost atribuit nici el)
  for (const r of [none, proxy, proven, noField]) assert.equal(r.ollama.running, false)
})

await check('detection: supported flags and reasons follow the hardware rules', async () => {
  const statuses = await detectEngines({
    platform: 'linux',
    enginesDir: join(tempRoot, 'empty-engines4'),
    hardware: HW_CPU16,
    pathEnv: '',
    homeDir: join(tempRoot, 'emptyhome'),
    probePort: async () => null,
  })
  const byId = Object.fromEntries(statuses.map((s) => [s.id, s]))
  assert.equal(byId.ollama.supported, true)
  assert.equal(byId.llamacpp.supported, true)
  assert.equal(byId.strata.supported, false)
  assert.match(byId.strata.unsupportedReason, /Strata needs/)
  assert.equal(byId.basalt.supported, false)
  assert.equal(byId.basalt.unsupportedReason, 'Basalt needs an NVIDIA Blackwell GPU (compute 12.x)')
  assert.equal(byId.vllm.supported, false)
  assert.match(byId.vllm.unsupportedReason, /vLLM needs/)
  // pe Blackwell, basalt si strata devin suportate
  const bw = await detectEngines({
    platform: 'linux',
    enginesDir: join(tempRoot, 'empty-engines5'),
    hardware: HW_BLACKWELL,
    pathEnv: '',
    homeDir: join(tempRoot, 'emptyhome'),
    probePort: async () => null,
  })
  const bwById = Object.fromEntries(bw.map((s) => [s.id, s]))
  assert.equal(bwById.basalt.supported, true)
  assert.equal(bwById.basalt.unsupportedReason, undefined)
  assert.equal(bwById.strata.supported, true)
  assert.equal(bwById.vllm.supported, true)
})

/* ================= row 34 (C1): the state -> buttons table ================= */

// README row 34 C1: Install only when not installed and not running; Stop only
// for children purr started; Start only when installed (purr or system) and
// not running (the rows 19-20 llamacpp/basalt rule stays); Update/Remove only
// for purr installs; an external engine (running, not installed, not started
// by purr) shows no Install and no Stop.
{
  const acts = (e) => engineRowButtons(e).map((b) => b.act + (b.disabled ? '(disabled)' : ''))
  const base = { id: 'ollama', running: false, supported: true }
  // none x stopped x supported: Install only
  assert.deepEqual(acts({ ...base, installed: 'none' }), ['install'])
  // purr x stopped: Update, Start, Remove (no Install - it is installed)
  assert.deepEqual(acts({ ...base, installed: 'purr', version: '0.4.0' }), ['update', 'start', 'remove-engine'])
  // system x stopped: Start only (no Update/Remove - not a purr install)
  assert.deepEqual(acts({ ...base, installed: 'system' }), ['start'])
  // purr x running x started by purr: Update, Stop, Remove (no Start - running)
  assert.deepEqual(acts({ ...base, installed: 'purr', version: '0.4.0', running: true, startedByPurr: true }), ['update', 'stop', 'remove-engine'])
  // system x running x started by purr: Stop only
  assert.deepEqual(acts({ ...base, installed: 'system', running: true, startedByPurr: true }), ['stop'])
  // system x running x NOT started by purr (a foreign server on the port):
  // nothing - Start is for not-running, Stop is for purr's own children
  assert.deepEqual(acts({ ...base, installed: 'system', running: true }), [])
  // none x running x started by purr (theoretically): Stop only
  assert.deepEqual(acts({ ...base, installed: 'none', running: true, startedByPurr: true }), ['stop'])
  // external: none x running x not started by purr -> no Install, no Stop
  const external = { ...base, installed: 'none', running: true }
  assert.deepEqual(acts(external), [])
  assert.equal(isExternalEngine(external), true)
  assert.equal(isExternalEngine({ ...base, installed: 'none' }), false, 'stopped and not installed is not external')
  assert.equal(isExternalEngine({ ...base, installed: 'system', running: true }), false, 'installed is not external')
  assert.equal(isExternalEngine({ ...base, installed: 'purr', running: true, startedByPurr: true }), false, 'purr installs are not external')
  // unsupported: no buttons in any state
  assert.deepEqual(acts({ ...base, installed: 'purr', version: '0.4.0', supported: false, unsupportedReason: 'no GPU' }), [])
  assert.deepEqual(acts({ ...base, installed: 'none', running: true, supported: false }), [])
  // the rows 19-20 rule: llamacpp/basalt Start is disabled until a model is
  // chosen below (and only when installed and not running)
  assert.deepEqual(acts({ id: 'llamacpp', installed: 'system', running: false, supported: true }), ['start(disabled)'])
  const llamacppStart = engineRowButtons({ id: 'llamacpp', installed: 'system', running: false, supported: true })[0]
  assert.equal(llamacppStart.title, 'Choose a model below')
  assert.deepEqual(acts({ id: 'basalt', installed: 'purr', version: '0.7.3', running: false, supported: true }), ['update', 'start(disabled)', 'remove-engine'])
  // a running llamacpp offers no Start at all (Start is for not-running)
  assert.deepEqual(acts({ id: 'llamacpp', installed: 'system', running: true, supported: true }), [])
  // not installed and not running: Install, not the disabled Start
  assert.deepEqual(acts({ id: 'llamacpp', installed: 'none', running: false, supported: true }), ['install'])
  // row 69: vllm's bare Start always failed (no model): disabled with the
  // hint; the manager's vLLM field starts it with an owner/name model
  assert.deepEqual(acts({ id: 'vllm', installed: 'system', running: false, supported: true }), ['start(disabled)'])
  // the external title explains the Stop rule
  assert.ok(EXTERNAL_TITLE.length > 0 && /only stops/.test(EXTERNAL_TITLE), EXTERNAL_TITLE)
  // positive control: the table is not vacuous - the Stop act exists for
  // purr's own children and never for a foreign server
  assert.ok(acts({ ...base, installed: 'system', running: true, startedByPurr: true }).includes('stop'))
  assert.ok(!acts({ ...base, installed: 'system', running: true }).includes('stop'))
}

/* ================= row 18 S5: pickAsset against the real asset lists ================= */

// Provenance (details in REPORT.md): the Ollama v0.40.22 and Basalt v0.7.3
// asset names are the ones setup design §0.2/§0.5 lists; the complete
// lists of all four releases and every digest below come from a single
// one-time GitHub API read (2026-12-15, names + digests + sizes only, never
// an archive or a binary). These are inert fixtures: the tests never touch
// the network.

/** Un asset asa cum il publica API-ul GitHub (digest 'sha256:<hex>'). */
function asset(name, digest, size) {
  return {
    name,
    digest,
    size,
    browser_download_url: `https://github.com/fx/fx/releases/download/fx/${encodeURIComponent(name)}`,
  }
}

// Ollama v0.40.22 (16 assets)
const OLLAMA_ASSETS = [
  asset("install.ps1", "sha256:95ad2c292dfdf29cecb4133a9a8366ca4d7a8d6522dbc6a2c5f895afe9b8dc9d", 23242),
  asset("install.sh", "sha256:17659c2456c9e65a3b11056b76da51774911cb822f47bf44f7f3ecc0c40528a8", 15993),
  asset("ollama-darwin.tgz", "sha256:52d17a0e4611b998c30aab437361a93503e0a9d0c9dc89e8f7eec21794aaa042", 193525367),
  asset("Ollama-darwin.zip", "sha256:5e6a73767627f0acf6df31e3b53382507d334ef070b7ddce8a21ab1c8508f14f", 236667483),
  asset("ollama-linux-amd64-mlx.tar.zst", "sha256:e878f4a37f7478abb5ebfb59a442f9641ac765503c0d321f5fce2a713c60467f", 1122520626),
  asset("ollama-linux-amd64-rocm.tar.zst", "sha256:4d05626988f4cb62d0e5076f67c8760f4ac6e77ffcda538cae16bcf1219a605f", 1066518003),
  asset("ollama-linux-amd64.tar.zst", "sha256:6145ff43ff5238ad5ff4ddec271f45ab87e6f068dd6be8c288b95417e78c4bc2", 1681162041),
  asset("ollama-linux-arm64-jetpack6.tar.zst", "sha256:dc843eda02010f0012e79711070620c78031e6cef7e7b2bac2f230950857a7a7", 291365895),
  asset("ollama-linux-arm64.tar.zst", "sha256:4bb660af9bfc4314f88ee6645860b95c261be56a1c8eaf1614cc97330dbaad1a", 1739627593),
  asset("ollama-windows-amd64-mlx.zip", "sha256:cdfd0c21e0d833d578f8ddc744ed1cc3191bff29cdc9cbbec24d29577e391a76", 927071906),
  asset("ollama-windows-amd64-rocm.zip", "sha256:6c605f1e61416c4e6dc105926459708962980bdead5a7d0fb09779f5bfce64dd", 282148504),
  asset("ollama-windows-amd64.zip", "sha256:8c07d3b7cdc20d8d5a5e129b44f2001e1bd55a06623c448ddcfa91673103f0a8", 1770695005),
  asset("ollama-windows-arm64.zip", "sha256:5365065ba4c90299453726ad209fbe018afca1f135e120ba0b2a3461e11797b7", 463763163),
  asset("Ollama.dmg", "sha256:d44b79008f1053e670463486f080ab894cba0198fa7346d0f3b1f47aebd48715", 237473923),
  asset("OllamaSetup.exe", "sha256:540e14f8a23d49aa0af3fdcd558e920834482b0c8dfcb8d61ae6356a923dd988", 2044830112),
  asset("sha256sum.txt", "sha256:713fa2b0f5534b87a617839cc74f15a3a59cf6834225a03a761e55165095a0d6", 1368),
]

// llama.cpp b12977 (38 assets, nightly)
const LLAMACPP_ASSETS = [
  asset("cudart-llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz", "sha256:55bdcd57443b431f9397a7256dc9d292ceb9b001e452405be0d72662bc948964", 594373580),
  asset("cudart-llama-b12977-bin-ubuntu-cuda-13.5-arm64.tar.gz", "sha256:30ce779518936d77631f76c507dfe944074b3b1e3018e900c4252377e1378853", 559873948),
  asset("cudart-llama-b12977-bin-ubuntu-cuda-13.5-x64.tar.gz", "sha256:3be25df1d65371c4d7bba014ed12b8c4f2fcc557c3df2202b781503b6b876ba2", 444080262),
  asset("cudart-llama-bin-win-cuda-12.4-x64.zip", "sha256:8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6", 391443627),
  asset("cudart-llama-bin-win-cuda-13.5-arm64.zip", "sha256:f89e7b2457f627d052dd99f42205ddfd01964454809754cdc649cffc74320dca", 278821062),
  asset("cudart-llama-bin-win-cuda-13.5-x64.zip", "sha256:c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba", 426314199),
  asset("llama-b12977-bin-android-arm64-snapdragon.tar.gz", "sha256:bf7fc2c1babfb5e51e0d4ead55936a5aa3a2e8376f779f35fdf10e9d57511397", 72231976),
  asset("llama-b12977-bin-android-arm64.tar.gz", "sha256:e3d3d0f3a643a3ede58be8d9d9dfde936fdaa61f589c6d9f62d7e0f22aa6dd27", 84114330),
  asset("llama-b12977-bin-linux-arm64-snapdragon.tar.gz", "sha256:520ae23d63a3dd31c9d2660c81155d400e8467c297a40b0fe4dfba7c0b784a22", 28732057),
  asset("llama-b12977-bin-macos-arm64.tar.gz", "sha256:3eca6041c3a4e1a42c56136c34b88c55f5dc52028b8947f3e688548de1d7b1c9", 17066377),
  asset("llama-b12977-bin-macos-x64.tar.gz", "sha256:3c8fd1a9910907f13bb47481499222bad2ad47d23772347cb1c16663ace83a0f", 12780508),
  asset("llama-b12977-bin-ubuntu-26.04-s390x.tar.gz", "sha256:0dc0fc9599a595fe9be8d3a9943905670b741afe18581e5e6987ec6111261713", 16580078),
  asset("llama-b12977-bin-ubuntu-arm64.tar.gz", "sha256:529eec8ca95e3efda5bfe0adc5d9b14ea034dfeb43d6916028f75e74aa071b8d", 19314037),
  asset("llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz", "sha256:894a5a682bf6dd95782b2f3225da8eb042ec99dc1d934b0d6d8ac1088a2b9ef9", 229754183),
  asset("llama-b12977-bin-ubuntu-cuda-13.5-arm64.tar.gz", "sha256:add44c88a3ba71f6738f7d8532786d1281a93606410e6e1cd53dd219828e0ca1", 228562021),
  asset("llama-b12977-bin-ubuntu-cuda-13.5-x64.tar.gz", "sha256:2681e4e0c6ce86cd6ff90130b830a8afbeeb8da66ecb31003c22fd9b3e12b043", 233670050),
  asset("llama-b12977-bin-ubuntu-openvino-2026.5-x64.tar.gz", "sha256:0edee1d1305417614648490fb093edbcb594a36e8323d8debca1d2b65c3b7740", 124061071),
  asset("llama-b12977-bin-ubuntu-rocm-10.0-x64.tar.gz", "sha256:5ceb725790715a57e3dce0f4098bb46e8794fcc7cebb1d8af828d033d6a5f911", 305991898),
  asset("llama-b12977-bin-ubuntu-s390x.tar.gz", "sha256:91c8e0f4a318ea6988c73b2b456408e7ec955baf474caa1bb828aab514959879", 18034455),
  asset("llama-b12977-bin-ubuntu-sycl-fp16-x64.tar.gz", "sha256:81de243af7e711ea5f1774f3402939a430745166fee1ca373d58a520b415b16e", 71016986),
  asset("llama-b12977-bin-ubuntu-sycl-fp32-x64.tar.gz", "sha256:eacf77e5cf4748f5cbde031759da700d67e016668b16f1394c67b18656bdd0ae", 70926615),
  asset("llama-b12977-bin-ubuntu-vulkan-arm64.tar.gz", "sha256:de471cf4f19b56cf41e08ea224ab821977a5d04073e493719e1b37fea0148611", 29302450),
  asset("llama-b12977-bin-ubuntu-vulkan-x64.tar.gz", "sha256:0c594d3959fc30b3bec61f7a6a488552bc78d97f3793ebd9e96400a4c168381a", 36505403),
  asset("llama-b12977-bin-ubuntu-x64.tar.gz", "sha256:59087e9af2e630a53bc41949c297b69a34d8c2b5aa6b60e1aa1fe11804d0a76b", 23770604),
  asset("llama-b12977-bin-ubuntu-zdnn-s390x.tar.gz", "sha256:c9394224259bc685de0b7b18f0bfb0aaecf6141226805c910b62aec2679c6e8d", 14630856),
  asset("llama-b12977-bin-win-cpu-arm64.zip", "sha256:623c2062368a14660c16d837c6b9c71e36981f21ed0bb80e226ac631552f0782", 13533655),
  asset("llama-b12977-bin-win-cpu-x64.zip", "sha256:1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8", 25598865),
  asset("llama-b12977-bin-win-cuda-12.4-x64.zip", "sha256:0a95aeee1a1289fb88b982f40885d9a404a5d924d127c8f8b75e6242a24a9591", 375547503),
  asset("llama-b12977-bin-win-cuda-13.5-arm64.zip", "sha256:fa95776ed7ee6ddcec7d795f67a41f6d93e021c6e82b1b3d68dfc81d66429444", 221886813),
  asset("llama-b12977-bin-win-cuda-13.5-x64.zip", "sha256:9498ee96fc0f1864422d0d9cc82edb0d5e604e3dc1b4dc80560d356a5d623a6e", 234761095),
  asset("llama-b12977-bin-win-opencl-adreno-arm64.zip", "sha256:10087b29ce4b7ea665cc3f4e2f869c5d27cbb5f88a2969e9fd5899d4ad420257", 14637073),
  asset("llama-b12977-bin-win-openvino-2026.5-x64.zip", "sha256:d19d678c9717ef5f4e8039896cd9d3d9d1cd9b95997f1c92ba2a529ce7aaf780", 107598979),
  asset("llama-b12977-bin-win-rocm-10.0-x64.zip", "sha256:b9db5b399f73743623151d88bd246588b733423e8fedc1566228ba08a78d3d9e", 314779399),
  asset("llama-b12977-bin-win-sycl-x64.zip", "sha256:4719923265119e7cf0ac75db245bcc69878657f5ea33eb0e10d399a3d8a32dd3", 174577407),
  asset("llama-b12977-bin-win-vulkan-arm64.zip", "sha256:11536dfbebeeecb78a628d7d25cc21cc620f685e90d1493b8cbf334078f79563", 26096892),
  asset("llama-b12977-bin-win-vulkan-x64.zip", "sha256:7eb25d19b6279242eadcd6bca45a1ffb2660b7de7fe074014ae6e2dc739c511f", 38599391),
  asset("llama-b12977-ui.tar.gz", "sha256:5808e23802e2933cee37d8ac9a38acf1c6d1163620bb254b33df088af5956bf9", 2727973),
  asset("llama-b12977-xcframework.zip", "sha256:d67f2446d7ba353cd7145f4fc5ff36f1b92698334ee1fefed81de4bacfbad322", 75635485),
]

// Niko1221/Strata v0.2.31 (21 assets; §0 does not list them all, read once)
const STRATA_ASSETS = [
  asset("install-manifest.txt", "sha256:237825f2d84c29620bd9fea4b93df30f8bbd99166aa1da09c377a75c321b3516", 545),
  asset("install.ps1", "sha256:231b6323ecd99b42ac645056a9c5d162b2e1610ad6d4a8956b24de996c86dde9", 16236),
  asset("install.sh", "sha256:d67f9fb21904dad2f19909452e67b79ba7f0fc93454b9447c3a02b91fc0002e4", 12331),
  asset("latest.json", "sha256:e13108494aede9774e9e158885f4247c7199b7869e699467ce7d67e8803bd60e", 2134),
  asset("SHA256SUMS.txt", "sha256:7c8b71f8fe6b7d6b201a2fba410a146a58258bfdc41606108aaa5befe6613d45", 1916),
  asset("Strata-0.2.31-linux-x86_64.AppImage", "sha256:17a31ac8f2fcbfe8953c5dc7ba6d11229f589db8a66a7146cfa4f5975612cbc0", 294431224),
  asset("Strata-0.2.31-linux-x86_64.AppImage.sig", "sha256:3896602a7697318b15dd95bd1348a4a7af3dc01b86acc2e3d615ac5b3dc0e4d0", 428),
  asset("Strata-0.2.31-macos-arm64.dmg", "sha256:ab2c9a9f3fa93193dfa9fb1f82147f31a44eaf11acf289015d98890850c708b8", 154028746),
  asset("Strata-0.2.31-windows-x64-setup.exe", "sha256:df876ed7f56df56ad8ae438dde10e5d1af76836c102dac664c1ea3cae1fc0c81", 104591822),
  asset("Strata-0.2.31-windows-x64-setup.exe.sig", "sha256:4760ef82ab5f77792e8db6c16e42990b557a90a5e46bfcc87c76b1b81dfb66fe", 428),
  asset("strata-control-0.1.80-linux-aarch64.tar.gz", "sha256:1c1e542e9b56ea06cb6076e4e378726bd6d3e9e20a95a8af7571e6e323c493c8", 80321491),
  asset("strata-control-0.1.80-linux-x86_64.tar.gz", "sha256:e160ee6ae39d7129d6b1133fb38b2d298b609969a62ba7cd41ef3f4b9dfe4cf9", 96744110),
  asset("strata-control-0.1.80-macos-arm64.tar.gz", "sha256:85af03adb45901fc1330cb9884aef3691b53e1452d17523628fbd574248aebe1", 43912515),
  asset("strata-control-0.1.80-windows-x86_64.zip", "sha256:4fc1cac2b13fc1d9d7691c318e629ff433e6815c7b40ea1c6b56d4cf40681374", 63731451),
  asset("strata-feed-linux-aarch64.json", "sha256:9fde4e07c335433a0146e0a1731688aa34a51278bc19248279fb4792ef03c998", 6136),
  asset("strata-feed-linux-aarch64.json.sig", "sha256:f9ced3a078cea5317d65f1aa3f3b327fe0585410201c7b9834b984768774e538", 151),
  asset("strata-feed.json", "sha256:16a9ec40780a95ba131a664d08d490df1fc9cdae60bf602056cc9479bb3aaa25", 60563),
  asset("strata-feed.json.sig", "sha256:694be7b95d79effa76f975b0f7e895db18b44da5caf955a0214552451f03cf65", 151),
  asset("strata-q4-lite-0.1.79-macos-arm64-metal.tar.gz", "sha256:7240b43619cf51f9f1649102cf4cb4eb1b24e323a1a9b6fece009f3c0e3210a7", 2960224),
  asset("Strata.app.tar.gz", "sha256:8964e9ff424a369d57144be724350a2377418f1b4f20d87a2d539ef089f1f6d0", 153883213),
  asset("Strata.app.tar.gz.sig", "sha256:b4f587a4b60a38a07c6a22612b219ecdc55300e2a3e0129fdc21b4687ea2ff3a", 404),
]

// jesdga95/basalt v0.7.3 (4 assets)
const BASALT_ASSETS = [
  asset("basalt-v0.7.3-linux-arm64.tar.gz", "sha256:1a325d51989301e7b1d88ceb0cd96084d939b0511259c461e49722657210b20a", 82764290),
  asset("basalt-v0.7.3-linux-x64.tar.gz", "sha256:800395a6520157e02096d9397548e8da0f492077e13b4c8fbc409659132852a3", 84640150),
  asset("basalt-v0.7.3-windows-arm64.zip", "sha256:41f47ed9a24d52bc97226d28ab87836b063488d0d574c680ef182e3ee421e87b", 79877272),
  asset("basalt-v0.7.3-windows-x64.zip", "sha256:7da2e73c36262bec8d7d320eea5ac13eb8257989ff031332bd4975535ab11fbb", 81687865),
]

/** Intel Arc: nici CUDA nici ROCm, deci ramura Vulkan (§5). */
const HW_INTEL = hw({ gpus: [{ vendor: 'intel', name: 'Intel Arc A770', vramMiB: 16384 }] })
/** NVIDIA cu driver 570: sub linia 580, deci doar familia CUDA 12 (§5). */
const HW_RTX570 = hw({ totalRamMiB: 32768, gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060', vramMiB: 12288, driver: '570.86.02', computeCap: '8.6' }] })
/** AMD pe Linux. */
const HW_AMD = hw({ gpus: [{ vendor: 'amd', name: 'AMD Radeon RX 7900 XTX', vramMiB: 24576 }] })
/** Windows x64, cu sau fara GPU. */
const HW_WIN_X64 = hw({ platform: 'win32', arch: 'x64', gpus: [] })
const HW_WIN_X64_NVID = hw({ platform: 'win32', arch: 'x64', gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4090', vramMiB: 24576, driver: '620.85.02', computeCap: '8.9' }] })
const HW_WIN_X64_AMD = hw({ platform: 'win32', arch: 'x64', gpus: [{ vendor: 'amd', name: 'AMD Radeon RX 7900 XTX', vramMiB: 24576 }] })
const HW_WIN_X64_INTEL = hw({ platform: 'win32', arch: 'x64', gpus: [{ vendor: 'intel', name: 'Intel Arc A770', vramMiB: 16384 }] })
const HW_WIN_ARM64 = hw({ platform: 'win32', arch: 'arm64', gpus: [] })
/** macOS x64 (Intel). */
const HW_MAC_X64 = hw({ platform: 'darwin', arch: 'x64', gpus: [] })
/** Linux arm64, CPU-only. */
const HW_LINUX_ARM = hw({ arch: 'arm64', gpus: [] })

const pickedNames = (picked) => picked.assets.map((a) => a.name)

await check('S5: ollama prinde assetul exact pentru fiecare platforma/GPU', () => {
  let r = pickAsset(OLLAMA_ASSETS, HW_CPU16, 'ollama')
  assert.deepEqual(pickedNames(r), ['ollama-linux-amd64.tar.zst'])
  assert.equal(r.description, 'linux-amd64')
  r = pickAsset(OLLAMA_ASSETS, HW_AMD, 'ollama')
  // the ROCm archive is an add-on over the base one (docs.ollama.com/linux)
  assert.deepEqual(pickedNames(r), ['ollama-linux-amd64.tar.zst', 'ollama-linux-amd64-rocm.tar.zst'])
  assert.match(r.description, /AMD ROCm/)
  r = pickAsset(OLLAMA_ASSETS, HW_LINUX_ARM, 'ollama')
  assert.deepEqual(pickedNames(r), ['ollama-linux-arm64.tar.zst'])
  r = pickAsset(OLLAMA_ASSETS, HW_WIN_X64, 'ollama')
  assert.deepEqual(pickedNames(r), ['ollama-windows-amd64.zip'])
  r = pickAsset(OLLAMA_ASSETS, HW_WIN_X64_AMD, 'ollama')
  // the same on Windows: 'extract additional packages into the same directory'
  assert.deepEqual(pickedNames(r), ['ollama-windows-amd64.zip', 'ollama-windows-amd64-rocm.zip'])
  r = pickAsset(OLLAMA_ASSETS, HW_WIN_ARM64, 'ollama')
  assert.deepEqual(pickedNames(r), ['ollama-windows-arm64.zip'])
  r = pickAsset(OLLAMA_ASSETS, HW_APPLE16, 'ollama')
  assert.deepEqual(pickedNames(r), ['ollama-darwin.tgz'])
  assert.equal(r.description, 'macos')
})

await check('S5: llama.cpp CUDA dupa driver - >= 580 prinde 13.x, altfel 12.x, plus cudart', () => {
  // driver 620: prima familia CUDA 13 din lista
  let r = pickAsset(LLAMACPP_ASSETS, HW_RTX3060, 'llamacpp')
  assert.deepEqual(pickedNames(r), [
    'llama-b12977-bin-ubuntu-cuda-13.5-x64.tar.gz',
    'cudart-llama-b12977-bin-ubuntu-cuda-13.5-x64.tar.gz',
  ])
  assert.equal(r.description, 'linux-x64 + NVIDIA CUDA 13.5')
  // driver 570 (< 580): doar familia 12
  r = pickAsset(LLAMACPP_ASSETS, HW_RTX570, 'llamacpp')
  assert.deepEqual(pickedNames(r), [
    'llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz',
    'cudart-llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz',
  ])
  assert.equal(r.description, 'linux-x64 + NVIDIA CUDA 12.8')
  // driver 620 dar release-ul nu are build 13.x: cade pe 12.x (un driver
  // nou ruleaza un build vechi de CUDA; inversul nu e adevarat)
  const noCuda13 = LLAMACPP_ASSETS.filter((a) => !a.name.includes('cuda-13'))
  r = pickAsset(noCuda13, HW_RTX3060, 'llamacpp')
  assert.deepEqual(pickedNames(r), [
    'llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz',
    'cudart-llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz',
  ])
  // Windows: aceeasi regula, arhive .zip
  r = pickAsset(LLAMACPP_ASSETS, HW_WIN_X64_NVID, 'llamacpp')
  assert.deepEqual(pickedNames(r), [
    'llama-b12977-bin-win-cuda-13.5-x64.zip',
    'cudart-llama-bin-win-cuda-13.5-x64.zip',
  ])
  r = pickAsset(LLAMACPP_ASSETS, hw({ platform: 'win32', arch: 'x64', gpus: [{ vendor: 'nvidia', name: 'fx', vramMiB: 8192, driver: '570.86.02' }] }), 'llamacpp')
  assert.deepEqual(pickedNames(r), [
    'llama-b12977-bin-win-cuda-12.4-x64.zip',
    'cudart-llama-bin-win-cuda-12.4-x64.zip',
  ])
})

await check('S5: llama.cpp - ROCm, Vulkan, CPU, arm64, macOS', () => {
  let r = pickAsset(LLAMACPP_ASSETS, HW_AMD, 'llamacpp')
  assert.deepEqual(pickedNames(r), ['llama-b12977-bin-ubuntu-rocm-10.0-x64.tar.gz'])
  assert.match(r.description, /AMD ROCm/)
  r = pickAsset(LLAMACPP_ASSETS, HW_WIN_X64_AMD, 'llamacpp')
  assert.deepEqual(pickedNames(r), ['llama-b12977-bin-win-rocm-10.0-x64.zip'])
  r = pickAsset(LLAMACPP_ASSETS, HW_INTEL, 'llamacpp')
  assert.deepEqual(pickedNames(r), ['llama-b12977-bin-ubuntu-vulkan-x64.tar.gz'])
  assert.match(r.description, /Vulkan/)
  r = pickAsset(LLAMACPP_ASSETS, HW_WIN_X64_INTEL, 'llamacpp')
  assert.deepEqual(pickedNames(r), ['llama-b12977-bin-win-vulkan-x64.zip'])
  // CPU-only: tiparul prinde exact build-ul ubuntu-x64, nu sycl/openvino/s390x
  r = pickAsset(LLAMACPP_ASSETS, HW_CPU16, 'llamacpp')
  assert.deepEqual(pickedNames(r), ['llama-b12977-bin-ubuntu-x64.tar.gz'])
  assert.equal(r.description, 'linux-x64')
  r = pickAsset(LLAMACPP_ASSETS, HW_WIN_X64, 'llamacpp')
  assert.deepEqual(pickedNames(r), ['llama-b12977-bin-win-cpu-x64.zip'])
  r = pickAsset(LLAMACPP_ASSETS, HW_LINUX_ARM, 'llamacpp')
  assert.deepEqual(pickedNames(r), ['llama-b12977-bin-ubuntu-arm64.tar.gz'])
  r = pickAsset(LLAMACPP_ASSETS, HW_APPLE16, 'llamacpp')
  assert.deepEqual(pickedNames(r), ['llama-b12977-bin-macos-arm64.tar.gz'])
  assert.equal(r.description, 'macos-arm64')
  r = pickAsset(LLAMACPP_ASSETS, HW_MAC_X64, 'llamacpp')
  assert.deepEqual(pickedNames(r), ['llama-b12977-bin-macos-x64.tar.gz'])
})

await check('S5: basalt si strata - nume exacte, macOS pentru basalt e refuzat', () => {
  let r = pickAsset(BASALT_ASSETS, HW_CPU16, 'basalt')
  assert.deepEqual(pickedNames(r), ['basalt-v0.7.3-linux-x64.tar.gz'])
  assert.equal(r.description, 'linux-x64')
  r = pickAsset(BASALT_ASSETS, HW_LINUX_ARM, 'basalt')
  assert.deepEqual(pickedNames(r), ['basalt-v0.7.3-linux-arm64.tar.gz'])
  r = pickAsset(BASALT_ASSETS, HW_WIN_X64, 'basalt')
  assert.deepEqual(pickedNames(r), ['basalt-v0.7.3-windows-x64.zip'])
  r = pickAsset(BASALT_ASSETS, HW_WIN_ARM64, 'basalt')
  assert.deepEqual(pickedNames(r), ['basalt-v0.7.3-windows-arm64.zip'])
  assert.throws(
    () => pickAsset(BASALT_ASSETS, HW_APPLE16, 'basalt'),
    /^Error: No suitable basalt build for darwin-arm64$/,
  )
  r = pickAsset(STRATA_ASSETS, HW_CPU16, 'strata')
  assert.deepEqual(pickedNames(r), ['install.sh'])
  r = pickAsset(STRATA_ASSETS, HW_WIN_X64, 'strata')
  assert.deepEqual(pickedNames(r), ['install.ps1'])
  r = pickAsset(STRATA_ASSETS, HW_APPLE16, 'strata')
  assert.deepEqual(pickedNames(r), ['install.sh'])
})

await check('S5: fara potrivire / digest lipsa / motor nevandut - esec zgomotos, niciodata o ghicire', () => {
  // forma exacta din plan: "No suitable <engine> build for ..."
  assert.throws(
    () => pickAsset(OLLAMA_ASSETS, HW_CPU16, 'llamacpp'),
    /^Error: No suitable llamacpp build for linux-x64$/,
  )
  // control pozitiv: acelasi tipar gaseste build-ul cand lista il are
  assert.doesNotThrow(() => pickAsset(LLAMACPP_ASSETS, HW_CPU16, 'llamacpp'))
  // un nume redenumit nu e ghicit ca potrivire (ollama compara nume exacte)
  const renamed = OLLAMA_ASSETS.map((a) =>
    a.name === 'ollama-linux-amd64.tar.zst' ? { ...a, name: 'ollama-linux-x64.tar.zst' } : a,
  )
  assert.throws(() => pickAsset(renamed, HW_CPU16, 'ollama'), /No suitable ollama build for linux-amd64/)
  // un asset fara digest publicat nu se download-eaza (decizia 4)
  const noDigest = LLAMACPP_ASSETS.map((a) =>
    a.name === 'llama-b12977-bin-ubuntu-x64.tar.gz' ? { ...a, digest: null } : a,
  )
  assert.throws(
    () => pickAsset(noDigest, HW_CPU16, 'llamacpp'),
    /Asset llama-b12977-bin-ubuntu-x64\.tar\.gz has no published SHA-256 digest; purr does not download files without a published hash/,
  )
  // build CUDA fara cudart corespunzator: refuz explicit, nu se ghiceste
  const noCudart = LLAMACPP_ASSETS.filter((a) => !a.name.startsWith('cudart-'))
  assert.throws(
    () => pickAsset(noCudart, HW_RTX3060, 'llamacpp'),
    /CUDA 13\.5 build was found but its matching cudart archive is missing/,
  )
  // vllm nu se instaleaza dintr-o arhiva de release (§5)
  assert.throws(
    () => pickAsset(OLLAMA_ASSETS, HW_CPU16, 'vllm'),
    /does not serve the vllm engine/,
  )
})

await check('S5: digestSha256 - digest publicat, prefix, majuscule, invalid, lipsa', () => {
  const hex = 'a'.repeat(64)
  assert.equal(digestSha256({ name: 'x', digest: `sha256:${hex}` }), hex)
  assert.equal(digestSha256({ name: 'x', digest: `SHA256:${hex.toUpperCase()}` }), hex)
  assert.equal(digestSha256({ name: 'x', digest: 'sha256:zz' }), null)
  assert.equal(digestSha256({ name: 'x', digest: null }), null)
  assert.equal(digestSha256({ name: 'x' }), null)
  // toate digest-urile din fixture-urile reale sunt valide (control pozitiv)
  for (const a of [...OLLAMA_ASSETS, ...LLAMACPP_ASSETS, ...STRATA_ASSETS, ...BASALT_ASSETS]) {
    assert.match(digestSha256(a) ?? '', /^[0-9a-f]{64}$/, a.name)
  }
})

/* ================= row 18: release lookup (cache, rate limit, nightly tag) ================= */

/**
 * Un server local node:http; intoarce portul, cererile vazute si un close().
 * Toate fetch-urile testelor row 18 trec prin el cu PURR_SETUP_TEST_ORIGIN.
 */
function startFakeServer(handler) {
  return new Promise((resolve, reject) => {
    const state = { requests: [], port: 0 }
    const srv = createServer((req, res) => {
      state.requests.push({ method: req.method, url: req.url, headers: req.headers })
      try {
        handler(req, res, state)
      } catch (e) {
        reject(e)
      }
    })
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      state.port = srv.address().port
      state.close = () =>
        new Promise((r) => {
          srv.closeAllConnections?.()
          srv.close(() => r())
        })
      resolve(state)
    })
  })
}

/** Ruleaza fn() cu PURR_SETUP_TEST_ORIGIN = http://127.0.0.1:<port>, apoi readuce valoarea. */
async function withTestOrigin(port, fn) {
  const prev = process.env['PURR_SETUP_TEST_ORIGIN']
  process.env['PURR_SETUP_TEST_ORIGIN'] = `http://127.0.0.1:${port}`
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env['PURR_SETUP_TEST_ORIGIN']
    else process.env['PURR_SETUP_TEST_ORIGIN'] = prev
  }
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

const FX_RELEASE = {
  tag_name: 'v1.2.3',
  prerelease: false,
  body: 'release notes',
  assets: [{ name: 'a.txt', digest: `sha256:${'a'.repeat(64)}`, size: 3 }],
}

await check('releases: latest e preluat, parsat si tinut in cache 10 minute', async () => {
  clearReleaseCache()
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(FX_RELEASE))
  })
  try {
    await withTestOrigin(srv.port, async () => {
      const r1 = await fetchLatestRelease('fx', 'repo')
      assert.equal(r1.tag_name, 'v1.2.3')
      assert.deepEqual(pickedNames({ assets: r1.assets }), ['a.txt'])
      assert.equal(srv.requests.length, 1)
      assert.equal(srv.requests[0].headers['user-agent'], 'purr')
      assert.equal(srv.requests[0].headers['accept'], 'application/vnd.github+json')
      // a doua apelare: din cache, zero cereri noi
      const r2 = await fetchLatestRelease('fx', 'repo')
      assert.equal(r2.tag_name, 'v1.2.3')
      assert.equal(srv.requests.length, 1)
      // TTL-ul expira la exact RELEASE_CACHE_TTL_MS (injectat prin now)
      assert.equal(RELEASE_CACHE_TTL_MS, 600_000)
      clearReleaseCache()
      let t = 1_000_000
      await fetchLatestRelease('fx', 'repo', { now: () => t })
      assert.equal(srv.requests.length, 2)
      t += RELEASE_CACHE_TTL_MS - 1
      await fetchLatestRelease('fx', 'repo', { now: () => t })
      assert.equal(srv.requests.length, 2, 'inca in TTL: trebuie sa vina din cache')
      t += 1
      await fetchLatestRelease('fx', 'repo', { now: () => t })
      assert.equal(srv.requests.length, 3, 'TTL-ul a expirat: fetch nou')
    })
  } finally {
    await srv.close()
  }
})

await check('releases: limita de rata GitHub numește limita si ora de reset', async () => {
  clearReleaseCache()
  const resetEpoch = Math.floor(Date.parse('2026-12-15T12:00:00Z') / 1000)
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(403, {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(resetEpoch),
      'content-type': 'application/json',
    })
    res.end(JSON.stringify({ message: 'API rate limit exceeded' }))
  })
  try {
    await assert.rejects(
      withTestOrigin(srv.port, () => fetchLatestRelease('fx', 'repo')),
      (e) => {
        assert.match(e.message, /rate limit/i)
        assert.match(e.message, /60 requests per hour unauthenticated/)
        assert.match(e.message, /2026-12-15T12:00:00\.000Z/)
        return true
      },
    )
  } finally {
    await srv.close()
  }
})

await check('releases: 404 si JSON invalid sunt erori explicite', async () => {
  clearReleaseCache()
  const srv = await startFakeServer((req, res) => {
    if (req.url.includes('/repos/fx/missing/')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'Not Found' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('not json at all')
  })
  try {
    await withTestOrigin(srv.port, async () => {
      await assert.rejects(
        fetchLatestRelease('fx', 'missing'),
        /^Error: No GitHub release found for fx\/missing \(latest\)$/,
      )
      await assert.rejects(fetchLatestRelease('fx', 'repo'), /answered invalid JSON/)
    })
  } finally {
    await srv.close()
  }
})

await check('releases: tag-ul nightly llama.cpp vine din nightly-tag.txt, apoi releases/tags/<tag>', async () => {
  clearReleaseCache()
  const latest = {
    tag_name: 'v1.1.1',
    prerelease: false,
    body: 'notes mention b12977 and b9999',
    assets: [
      {
        name: 'nightly-tag.txt',
        digest: `sha256:${'b'.repeat(64)}`,
        size: 7,
        browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/v1.1.1/nightly-tag.txt',
      },
    ],
  }
  const nightly = {
    tag_name: 'b12977',
    prerelease: true,
    body: '',
    assets: [{ name: 'llama-b12977-bin-ubuntu-x64.tar.gz', digest: `sha256:${'c'.repeat(64)}`, size: 5 }],
  }
  const srv = await startFakeServer((req, res) => {
    const json = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.url === '/repos/ggml-org/llama.cpp/releases/latest') return json(latest)
    if (req.url === '/ggml-org/llama.cpp/releases/download/v1.1.1/nightly-tag.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('b12977\n')
      return
    }
    if (req.url === '/repos/ggml-org/llama.cpp/releases/tags/b12977') return json(nightly)
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  try {
    await withTestOrigin(srv.port, async () => {
      const r = await fetchLlamacppNightlyRelease()
      assert.equal(r.tag_name, 'b12977')
      assert.equal(r.prerelease, true)
      assert.deepEqual(pickedNames({ assets: r.assets }), ['llama-b12977-bin-ubuntu-x64.tar.gz'])
      // 3 cereri: latest + nightly-tag.txt + tags/b12977
      assert.equal(srv.requests.length, 3)
      // URL-ul github.com al tag-ului a fost inlocuit de origin-ul de test
      assert.ok(
        srv.requests.some((q) => q.url === '/ggml-org/llama.cpp/releases/download/v1.1.1/nightly-tag.txt'),
        'the github.com download URL must be replaced by the test origin',
      )
      // cache-ul separa tag-urile: un alt tag se cere de la server
      const other = { tag_name: 'b2222', prerelease: true, body: '', assets: [] }
      srv.requests.length = 0
      // handler-ul existent da 404 pe tags/b2222; il tratam ca 404 explicit
      await assert.rejects(fetchReleaseByTag('ggml-org', 'llama.cpp', 'b2222'), /No GitHub release found/)
      assert.equal(srv.requests.length, 1)
      void other
    })
  } finally {
    await srv.close()
  }
})

await check('releases: fallback la tag-ul din body, apoi esec explicit cand nu exista tag', async () => {
  clearReleaseCache()
  const latest = {
    tag_name: 'v1.1.1',
    prerelease: false,
    body: 'the nightly is b9876 now',
    assets: [],
  }
  const nightly = { tag_name: 'b9876', prerelease: true, body: '', assets: [] }
  let mode = 'body'
  const srv = await startFakeServer((req, res) => {
    const json = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.url === '/repos/ggml-org/llama.cpp/releases/latest') {
      return json(mode === 'body' ? latest : { ...latest, body: 'no binaries here' })
    }
    if (req.url === '/repos/ggml-org/llama.cpp/releases/tags/b9876') return json(nightly)
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  try {
    await withTestOrigin(srv.port, async () => {
      const r = await fetchLlamacppNightlyRelease()
      assert.equal(r.tag_name, 'b9876')
      // fara asset nightly-tag.txt si fara tag in body: eroare explicita
      mode = 'notag'
      clearReleaseCache()
      await assert.rejects(
        fetchLlamacppNightlyRelease(),
        /The llama\.cpp nightly tag was not found: the latest release carries neither a nightly-tag\.txt asset nor a tag in its body/,
      )
    })
  } finally {
    await srv.close()
  }
})

/* ================= row 18 S6: download (fakes locale, zero retea) ================= */

const MIB = 1048576

await check('S6: download complet - SHA-256 verificat, progress monoton, .part redeschuminit', async () => {
  const content = Buffer.from('hello purr download 12345')
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(200, { 'content-length': String(content.length) })
    res.end(content)
  })
  try {
    const dest = join(tempRoot, 'dl1', 'file.bin')
    const progress = []
    await withTestOrigin(srv.port, () =>
      download(
        { url: 'https://api.github.com/files/full', dest, sha256: sha256Hex(content) },
        new AbortController().signal,
        (done, total) => progress.push([done, total]),
      ),
    )
    assert.equal(readFileSync(dest).toString(), 'hello purr download 12345')
    assert.ok(!existsSync(`${dest}.part`), '.part trebuie redeschuminit la succes')
    assert.ok(progress.length > 0)
    assert.deepEqual(progress[progress.length - 1], [content.length, content.length])
    for (let i = 1; i < progress.length; i++) {
      assert.ok(progress[i][0] >= progress[i - 1][0], 'progress monoton')
    }
    assert.equal(srv.requests.length, 1)
  } finally {
    await srv.close()
  }
})

await check('S6: reluare cu Range - un .part existent continua de unde s-a oprit (206)', async () => {
  const content = Buffer.from('0123456789ABCDEFGHIJ')
  const partContent = content.subarray(0, 8)
  const srv = await startFakeServer((req, res) => {
    const range = req.headers.range
    if (range) {
      const start = Number(/^bytes=(\d+)-$/.exec(range)[1])
      res.writeHead(206, {
        'content-length': String(content.length - start),
        'content-range': `bytes ${start}-${content.length - 1}/${content.length}`,
      })
      res.end(content.subarray(start))
      return
    }
    res.writeHead(200, { 'content-length': String(content.length) })
    res.end(content)
  })
  try {
    const dest = join(tempRoot, 'dl2', 'file.bin')
    mkdirSync(join(tempRoot, 'dl2'), { recursive: true })
    writeFileSync(`${dest}.part`, partContent)
    await withTestOrigin(srv.port, () =>
      download(
        { url: 'https://api.github.com/files/resume', dest, sha256: sha256Hex(content) },
        new AbortController().signal,
        () => {},
      ),
    )
    assert.equal(readFileSync(dest).toString(), content.toString())
    assert.ok(!existsSync(`${dest}.part`))
    assert.equal(srv.requests[0].headers.range, 'bytes=8-', 'clientul a cerut reluarea de la octetul 8')
  } finally {
    await srv.close()
  }
})

await check('S6: serverul ignora Range (200) - download-ul de la zero, nu concatenare', async () => {
  const content = Buffer.from('full content from scratch')
  const srv = await startFakeServer((_req, res) => {
    // ignora intentionat Range: raspunde 200 cu intreg fisierul
    res.writeHead(200, { 'content-length': String(content.length) })
    res.end(content)
  })
  try {
    const dest = join(tempRoot, 'dl3', 'file.bin')
    mkdirSync(join(tempRoot, 'dl3'), { recursive: true })
    writeFileSync(`${dest}.part`, 'STALEPART')
    await withTestOrigin(srv.port, () =>
      download(
        { url: 'https://api.github.com/files/restart', dest, sha256: sha256Hex(content) },
        new AbortController().signal,
        () => {},
      ),
    )
    assert.equal(readFileSync(dest).toString(), content.toString())
    assert.ok(srv.requests[0].headers.range, 'clientul a incercat reluarea')
  } finally {
    await srv.close()
  }
})

await check('S6: hashul difera - .part sters si CHECKSUM_MISMATCH_MESSAGE', async () => {
  const srv = await startFakeServer((_req, res) => {
    const wrong = Buffer.from('wrong content here')
    res.writeHead(200, { 'content-length': String(wrong.length) })
    res.end(wrong)
  })
  try {
    const dest = join(tempRoot, 'dl4', 'file.bin')
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        download(
          { url: 'https://api.github.com/files/bad', dest, sha256: sha256Hex('right content here') },
          new AbortController().signal,
          () => {},
        ),
      ),
      (e) => {
        assert.equal(e.message, CHECKSUM_MISMATCH_MESSAGE)
        return true
      },
    )
    assert.ok(!existsSync(dest))
    assert.ok(!existsSync(`${dest}.part`), '.part e sters cand hashul nu se potriveste')
  } finally {
    await srv.close()
  }
})

await check('S6: anulare - .part ramane pe disc si urmatoarea reluare il termina', async () => {
  const full = Buffer.from(Array.from({ length: 16384 }, (_, i) => i % 251))
  const srv = await startFakeServer((req, res) => {
    const range = req.headers.range
    if (range) {
      const start = Number(/^bytes=(\d+)-$/.exec(range)[1])
      res.writeHead(206, {
        'content-length': String(full.length - start),
        'content-range': `bytes ${start}-${full.length - 1}/${full.length}`,
      })
      res.end(full.subarray(start))
      return
    }
    // prima cerere: un chunk si stagnare (clientul va anula)
    res.writeHead(200, { 'content-length': String(full.length) })
    res.write(full.subarray(0, 4096))
  })
  try {
    const dest = join(tempRoot, 'dl5', 'file.bin')
    const controller = new AbortController()
    let aborted = false
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        download(
          { url: 'https://api.github.com/files/cancel', dest, sha256: sha256Hex(full) },
          controller.signal,
          (done) => {
            if (done >= 4096 && !aborted) {
              aborted = true
              // lasa timp ca chunk-ul primit sa ajunga pe disc in .part
              setTimeout(() => controller.abort(), 30)
            }
          },
        ),
      ),
      (e) => {
        assert.equal(e.name, 'AbortError')
        assert.equal(e.message, 'Download cancelled')
        return true
      },
    )
    const part = `${dest}.part`
    assert.ok(existsSync(part), '.part ramane pentru reluare')
    assert.ok(statSync(part).size < full.length, '.part e partial')
    // reluarea foloseste .part ramas si termina fisierul cu hashul corect
    await withTestOrigin(srv.port, () =>
      download(
        { url: 'https://api.github.com/files/cancel', dest, sha256: sha256Hex(full) },
        new AbortController().signal,
        () => {},
      ),
    )
    assert.ok(readFileSync(dest).equals(full), 'continutul final e cel complet')
    assert.ok(!existsSync(part))
  } finally {
    await srv.close()
  }
})

await check('S6: redirect catre host inafara allowlist-ului - refuzat cu hostul numit', async () => {
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(302, { location: 'https://evil.example.com/steal' })
    res.end()
  })
  try {
    const dest = join(tempRoot, 'dl6', 'file.bin')
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        download(
          { url: 'https://api.github.com/start', dest, sha256: 'a'.repeat(64) },
          new AbortController().signal,
          () => {},
        ),
      ),
      /evil\.example\.com/,
    )
    assert.equal(srv.requests.length, 1, 'nu s-a facut a doua cerere, nici macar catre hostul rau')
    assert.ok(!existsSync(dest))
  } finally {
    await srv.close()
  }
})

await check('S6: cu override activ, redirectul catre alt port e refuzat cu hostul numit', async () => {
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${srv.port + 1}/x` })
    res.end()
  })
  try {
    const dest = join(tempRoot, 'dl7', 'file.bin')
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        download(
          { url: 'https://api.github.com/start', dest, sha256: 'a'.repeat(64) },
          new AbortController().signal,
          () => {},
        ),
      ),
      new RegExp(`127\\.0\\.0\\.1:${srv.port + 1}`),
    )
    assert.equal(srv.requests.length, 1)
  } finally {
    await srv.close()
  }
})

await check('S6: redirect - lanț de 3 hopuri merge, bucla peste 5 esueaza', async () => {
  const content = Buffer.from('after three hops')
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/a') {
      res.writeHead(302, { location: '/b' })
      res.end()
      return
    }
    if (req.url === '/b') {
      res.writeHead(302, { location: '/c' })
      res.end()
      return
    }
    if (req.url === '/c') {
      res.writeHead(200, { 'content-length': String(content.length) })
      res.end(content)
      return
    }
    if (req.url === '/loop') {
      res.writeHead(302, { location: '/loop' })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  try {
    const dest = join(tempRoot, 'dl8', 'file.bin')
    await withTestOrigin(srv.port, () =>
      download(
        { url: 'https://api.github.com/a', dest, sha256: sha256Hex(content) },
        new AbortController().signal,
        () => {},
      ),
    )
    assert.equal(readFileSync(dest).toString(), content.toString())
    assert.equal(srv.requests.length, 3, 'Location relativ rezolvat fata de URL-ul curent')
    // bucla: initial + 5 hopuri urmate, al 6-lea 3xx e refuzat
    const loopDest = join(tempRoot, 'dl8', 'loop.bin')
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        download(
          { url: 'https://api.github.com/loop', dest: loopDest, sha256: 'a'.repeat(64) },
          new AbortController().signal,
          () => {},
        ),
      ),
      /Too many redirects: more than 5 hops/,
    )
    assert.equal(srv.requests.length, 3 + 6, 'initial + 5 hopuri permise + raspunsul care opreste')
  } finally {
    await srv.close()
  }
})

await check('S6: verificare de disc - refuza inainte de fetch cand liberul e mic (sursa injectabila)', async () => {
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(200)
    res.end('x')
  })
  try {
    const dest = join(tempRoot, 'dl9', 'file.bin')
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        download(
          {
            url: 'https://api.github.com/files/big',
            dest,
            sha256: 'a'.repeat(64),
            sizeBytes: 100 * MIB,
          },
          new AbortController().signal,
          () => {},
          { freeSpaceMiB: async () => 1 },
        ),
      ),
      (e) => {
        assert.match(e.message, /Not enough disk space/)
        assert.match(e.message, /needs about 110 MiB/)
        assert.match(e.message, /1 MiB are free/)
        return true
      },
    )
    assert.equal(srv.requests.length, 0, 'refuza inainte de orice cerere')
    assert.ok(!existsSync(dest))
  } finally {
    await srv.close()
  }
})

await check('S6: verificare de disc - trece cand liberul e suficient (sursa injectabila)', async () => {
  const content = Buffer.from('small enough')
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(200, { 'content-length': String(content.length) })
    res.end(content)
  })
  try {
    const dest = join(tempRoot, 'dl10', 'file.bin')
    await withTestOrigin(srv.port, () =>
      download(
        {
          url: 'https://api.github.com/files/small',
          dest,
          sha256: sha256Hex(content),
          sizeBytes: 10 * MIB,
        },
        new AbortController().signal,
        () => {},
        { freeSpaceMiB: async () => 1000 },
      ),
    )
    assert.equal(readFileSync(dest).toString(), content.toString())
  } finally {
    await srv.close()
  }
})

await check('S6: header-ele spec-ului trec catre server; 401 e eroare', async () => {
  const content = Buffer.from('authorized content')
  const srv = await startFakeServer((req, res) => {
    if (req.headers.authorization !== 'Bearer fx-token') {
      res.writeHead(401)
      res.end()
      return
    }
    res.writeHead(200, { 'content-length': String(content.length) })
    res.end(content)
  })
  try {
    const dest = join(tempRoot, 'dl11', 'file.bin')
    await withTestOrigin(srv.port, async () => {
      await assert.rejects(
        download(
          { url: 'https://api.github.com/files/gated', dest, sha256: sha256Hex(content) },
          new AbortController().signal,
          () => {},
        ),
        /HTTP 401/,
      )
      await download(
        {
          url: 'https://api.github.com/files/gated',
          dest,
          sha256: sha256Hex(content),
          headers: { Authorization: 'Bearer fx-token' },
        },
        new AbortController().signal,
        () => {},
      )
    })
    assert.equal(readFileSync(dest).toString(), content.toString())
    assert.equal(srv.requests[0].headers.authorization, undefined)
    assert.equal(srv.requests[1].headers.authorization, 'Bearer fx-token')
  } finally {
    await srv.close()
  }
})

await check('S6: fara override - doar HTTPS si doar hosturi din allowlist (inainte de retea)', async () => {
  const prev = process.env['PURR_SETUP_TEST_ORIGIN']
  delete process.env['PURR_SETUP_TEST_ORIGIN']
  try {
    const dest = join(tempRoot, 'dl12', 'file.bin')
    const run = (url) =>
      download(
        { url, dest, sha256: 'a'.repeat(64) },
        new AbortController().signal,
        () => {},
      )
    await assert.rejects(run('http://api.github.com/x'), /downloads must use HTTPS/)
    await assert.rejects(run('ftp://api.github.com/x'), /downloads must use HTTPS/)
    await assert.rejects(run('https://evil.example.com/x'), /not in the download allowlist/)
    assert.ok(!existsSync(dest))
  } finally {
    if (prev !== undefined) process.env['PURR_SETUP_TEST_ORIGIN'] = prev
  }
})

await check('S6: SHA-256 obligatoriu - gol sau invalid e eroare; prefixul sha256: e acceptat', async () => {
  const dest = join(tempRoot, 'dl13', 'file.bin')
  const run = (sha256, url = 'https://github.com/x') =>
    download(
      { url, dest, sha256 },
      new AbortController().signal,
      () => {},
    )
  await assert.rejects(run(''), /SHA-256/)
  await assert.rejects(run('zz'), /SHA-256/)
  await assert.rejects(run(undefined), /SHA-256/)
  // prefixul optionat e acceptat (verificat intr-un download real mai jos)
  const content = Buffer.from('prefix form')
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(200, { 'content-length': String(content.length) })
    res.end(content)
  })
  try {
    await withTestOrigin(srv.port, () =>
      download(
        { url: 'https://api.github.com/files/prefix', dest, sha256: `sha256:${sha256Hex(content)}` },
        new AbortController().signal,
        () => {},
      ),
    )
    assert.equal(readFileSync(dest).toString(), content.toString())
  } finally {
    await srv.close()
  }
})

await check('S6: anulare inainte de start - AbortError, nicio cerere', async () => {
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(200)
    res.end('x')
  })
  try {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        download(
          { url: 'https://api.github.com/files/x', dest: join(tempRoot, 'dl14', 'file.bin'), sha256: 'a'.repeat(64) },
          controller.signal,
          () => {},
        ),
      ),
      (e) => {
        assert.equal(e.name, 'AbortError')
        return true
      },
    )
    assert.equal(srv.requests.length, 0)
  } finally {
    await srv.close()
  }
})

await check('S6: 416 (Range inafara finalului) - .part sters si download de la zero', async () => {
  const content = Buffer.from('A'.repeat(100))
  const srv = await startFakeServer((req, res) => {
    const range = req.headers.range
    if (range) {
      const start = Number(/^bytes=(\d+)-$/.exec(range)[1])
      if (start >= content.length) {
        res.writeHead(416, { 'content-range': `bytes */${content.length}` })
        res.end()
        return
      }
      res.writeHead(206, {
        'content-length': String(content.length - start),
        'content-range': `bytes ${start}-${content.length - 1}/${content.length}`,
      })
      res.end(content.subarray(start))
      return
    }
    res.writeHead(200, { 'content-length': String(content.length) })
    res.end(content)
  })
  try {
    const dest = join(tempRoot, 'dl15', 'file.bin')
    mkdirSync(join(tempRoot, 'dl15'), { recursive: true })
    // .partul are deja tot fisierul: serverul raspunde 416 la bytes=100-
    writeFileSync(`${dest}.part`, content)
    await withTestOrigin(srv.port, () =>
      download(
        { url: 'https://api.github.com/files/full100', dest, sha256: sha256Hex(content), sizeBytes: 100 },
        new AbortController().signal,
        () => {},
      ),
    )
    assert.ok(readFileSync(dest).equals(content))
    assert.equal(srv.requests.length, 2, 'prima cu Range (416), a doua de la zero')
    assert.equal(srv.requests[0].headers.range, 'bytes=100-')
    assert.equal(srv.requests[1].headers.range, undefined)
  } finally {
    await srv.close()
  }
})

/* ================= row 18 S7: archive extraction (fixtures built here) ================= */

/* ---- constructoarele de tar (ustar), folosite de fixture-urile de mai jos ---- */

function writeOctal(buf, offset, len, value) {
  const s = value.toString(8).padStart(len - 1, '0')
  buf.write(s, offset, len - 1, 'latin1')
  buf[offset + len - 1] = 0
}

function tarHeader({ name, size = 0, typeFlag = '0', mode = 0o644, linkName = '' }) {
  const b = Buffer.alloc(512)
  b.write(String(name).slice(0, 100), 0, 100, 'utf8')
  writeOctal(b, 100, 8, mode)
  writeOctal(b, 108, 8, 0)
  writeOctal(b, 116, 8, 0)
  writeOctal(b, 124, 12, size)
  writeOctal(b, 136, 12, 1700000000)
  for (let i = 148; i < 156; i++) b[i] = 0x20
  b.write(typeFlag, 156, 1, 'latin1')
  b.write(String(linkName).slice(0, 100), 157, 100, 'utf8')
  b.write('ustar\0', 257, 6, 'latin1')
  b.write('00', 263, 2, 'latin1')
  b.write('purr', 265, 32, 'utf8')
  b.write('purr', 297, 32, 'utf8')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += b[i]
  writeOctal(b, 148, 8, sum)
  return b
}

function tarFile(name, content, typeFlag = '0') {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
  const blocks = [tarHeader({ name, size: data.length, typeFlag })]
  if (data.length > 0) {
    const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512)
    data.copy(pad)
    blocks.push(pad)
  }
  return Buffer.concat(blocks)
}

function tarDir(name) {
  return tarHeader({ name: name.endsWith('/') ? name : `${name}/`, size: 0, typeFlag: '5', mode: 0o755 })
}

function tarSymlink(name, target) {
  return tarHeader({ name, size: 0, typeFlag: '2', linkName: target, mode: 0o777 })
}

/** Antet GNU 'L': numele complet in blocul de date; intrarea reala urmeaza. */
function tarGNUlongName(fullName) {
  const data = Buffer.alloc(512)
  data.write(fullName, 0, 511, 'utf8')
  // ca GNU tar: size = lungimea numelui + NUL-ul final
  return Buffer.concat([tarHeader({ name: '././@LongLink', size: Buffer.byteLength(fullName) + 1, typeFlag: 'L' }), data])
}

/** Inregistrare pax "<len> <cheie>=<valoare>\n", cu lungimea fixata iterativ. */
function paxRecord(key, value) {
  const kv = `${key}=${value}\n`
  let len = kv.length + 3
  for (;;) {
    const candidate = len.toString().length + 1 + kv.length
    if (candidate === len) break
    len = candidate
  }
  return Buffer.from(`${len} ${kv}`, 'utf8')
}

function tarPaxEntry(pathValue, realName, content) {
  const record = paxRecord('path', pathValue)
  const data = Buffer.alloc(512)
  record.copy(data)
  return Buffer.concat([
    tarHeader({ name: realName.slice(0, 99), size: record.length, typeFlag: 'x' }),
    data,
    tarFile(realName, content),
  ])
}

function buildTar(entries) {
  return Buffer.concat([...entries, Buffer.alloc(1024)]) // terminator: doua blocuri zero
}

function zstdBuffer(buf) {
  return new Promise((resolve, reject) => {
    const z = createZstdCompress()
    const chunks = []
    z.on('data', (c) => chunks.push(c))
    z.on('end', () => resolve(Buffer.concat(chunks)))
    z.on('error', reject)
    z.end(buf)
  })
}

/** Constructoare zip (stored, fara compresie) pentru fixture-urile S7. */
function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  let centralSize = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const dataBuf =
      e.symlinkTarget !== undefined
        ? Buffer.from(e.symlinkTarget, 'utf8')
        : (e.data ?? Buffer.alloc(0))
    const crc = crc32(dataBuf) >>> 0
    const mode =
      e.symlinkTarget !== undefined
        ? (0o120777 << 16) >>> 0
        : e.dir
          ? (0o040777 << 16) >>> 0
          : (0o100644 << 16) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(Buffer.concat([local, nameBuf, dataBuf]))
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4) // version made by: Unix (unzip citeste permisiunile din aici)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(mode, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(Buffer.concat([central, nameBuf]))
    centralSize += 46 + nameBuf.length
    offset += local.length + nameBuf.length + dataBuf.length
  }
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, ...centralParts, eocd])
}

/** Dupa un refuz: tinta nu exista si nu ramane folder temporar langa ea. */
function assertNothingExtracted(parent, baseName) {
  assert.ok(!existsSync(join(parent, baseName)), 'tinta nu trebuie sa existe dupa un refuz')
  const leftovers = readdirSync(parent).filter((n) => n.startsWith(`.${baseName}.tmp-`))
  assert.deepEqual(leftovers, [], 'folderul temporar trebuie sters')
}

await check('S7: .tar.gz se extrage - directoare, fisiere, symlink intern', async () => {
  const parent = join(tempRoot, 's7a')
  mkdirSync(parent, { recursive: true })
  const tar = buildTar([
    tarDir('pkg'),
    tarFile('pkg/hello.txt', 'hello purr!\n'),
    tarFile('pkg/sub/deep.txt', 'deep content'),
    tarSymlink('pkg/link', 'hello.txt'),
  ])
  const archive = join(parent, 'fx.tar.gz')
  writeFileSync(archive, gzipSync(tar))
  const target = join(parent, 'target')
  await extractArchive(archive, target)
  assert.equal(readFileSync(join(target, 'pkg', 'hello.txt'), 'utf8'), 'hello purr!\n')
  assert.equal(readFileSync(join(target, 'pkg', 'sub', 'deep.txt'), 'utf8'), 'deep content')
  assert.ok(existsSync(join(target, 'pkg')))
  assert.equal(readlinkSync(join(target, 'pkg', 'link')), 'hello.txt')
  assert.deepEqual(readdirSync(parent).filter((n) => n.includes('.tmp-')), [])
})

await check('S7: .tgz si .tar.zst (createZstdCompress) se extrag', async () => {
  const parent = join(tempRoot, 's7b')
  mkdirSync(parent, { recursive: true })
  const tar = buildTar([tarFile('a.txt', 'both formats work')])
  const tgz = join(parent, 'fx.tgz')
  writeFileSync(tgz, gzipSync(tar))
  const zst = join(parent, 'fx.tar.zst')
  writeFileSync(zst, await zstdBuffer(tar))
  await extractArchive(tgz, join(parent, 't1'))
  assert.equal(readFileSync(join(parent, 't1', 'a.txt'), 'utf8'), 'both formats work')
  await extractArchive(zst, join(parent, 't2'))
  assert.equal(readFileSync(join(parent, 't2', 'a.txt'), 'utf8'), 'both formats work')
})

await check('S7: nume lungi GNU (L) si pax (x) se extrag sub numele complet', async () => {
  const parent = join(tempRoot, 's7c')
  mkdirSync(parent, { recursive: true })
  const longGnu = `pkg/${'g'.repeat(120)}.txt`
  const longPax = `other/${'p'.repeat(130)}.txt`
  const tar = buildTar([
    tarGNUlongName(longGnu),
    tarFile(longGnu.slice(0, 99), 'gnu long name'),
    tarPaxEntry(longPax, 'dummy.txt', 'pax path'),
  ])
  const archive = join(parent, 'fx.tar.gz')
  writeFileSync(archive, gzipSync(tar))
  const target = join(parent, 'target')
  await extractArchive(archive, target)
  assert.equal(readFileSync(join(target, longGnu), 'utf8'), 'gnu long name')
  assert.equal(readFileSync(join(target, longPax), 'utf8'), 'pax path')
})

await check('S7: intrari periculoase sunt refuzate si nu lasa nimic in tinta', async () => {
  const parent = join(tempRoot, 's7d')
  mkdirSync(parent, { recursive: true })
  const cases = [
    { tag: 'dotdot', entries: [tarFile('../evil.txt', 'bad')], pattern: /"\.\." segments/ },
    { tag: 'abs', entries: [tarFile('/abs.txt', 'bad')], pattern: /absolute paths/ },
    { tag: 'winabs', entries: [tarFile('C:\\Windows\\evil.txt', 'bad')], pattern: /absolute paths/ },
    { tag: 'unc', entries: [tarFile('\\\\server\\share', 'bad')], pattern: /absolute paths/ },
    { tag: 'symlink-escape', entries: [tarSymlink('link', '../../escape')], pattern: /leaves the extraction folder/ },
    { tag: 'symlink-abs-outside', entries: [tarSymlink('link', '/usr/bin')], pattern: /leaves the extraction folder/ },
    { tag: 'device', entries: [tarHeader({ name: 'dev', size: 0, typeFlag: '3' })], pattern: /device files/ },
    { tag: 'hardlink', entries: [tarFile('hl', 'x', '1')], pattern: /hardlinks/ },
    { tag: 'empty-name', entries: [tarFile('', 'x')], pattern: /empty name/ },
  ]
  for (const [i, c] of cases.entries()) {
    const dir = join(parent, `case${i}`)
    mkdirSync(dir, { recursive: true })
    const archive = join(dir, 'fx.tar.gz')
    writeFileSync(archive, gzipSync(buildTar(c.entries)))
    await assert.rejects(extractArchive(archive, join(dir, 'target')), c.pattern, c.tag)
    assertNothingExtracted(dir, 'target')
    assert.ok(!existsSync(join(dir, 'evil.txt')), `${c.tag}: nimic in afara tintei`)
  }
})

await check('S7: checksum stricat si arhiva trunchiata sunt refuzate', async () => {
  const parent = join(tempRoot, 's7e')
  mkdirSync(parent, { recursive: true })
  const tar = buildTar([tarFile('a.txt', 'x')])
  const broken = Buffer.from(tar)
  broken[10] = broken[10] === 0x41 ? 0x42 : 0x41 // un byte din campul de nume
  const brokenPath = join(parent, 'broken.tar.gz')
  writeFileSync(brokenPath, gzipSync(broken))
  await assert.rejects(
    extractArchive(brokenPath, join(parent, 't1')),
    /corrupt tar header \(checksum/,
  )
  // trunchiata: fara terminatorul de zero blocuri si, intr-un caz, si in
  // mijlocul datelor unui fisier
  const cut = tar.subarray(0, 1024) // antet + un singur bloc de date, fara terminator
  const cutPath = join(parent, 'cut.tar.gz')
  writeFileSync(cutPath, gzipSync(cut))
  await assert.rejects(
    extractArchive(cutPath, join(parent, 't2')),
    /ended without a terminator/,
  )
  const cutMid = tar.subarray(0, 700) // antet + 188 octeti din blocul de date
  const cutMidPath = join(parent, 'cutmid.tar.gz')
  writeFileSync(cutMidPath, gzipSync(cutMid))
  await assert.rejects(
    extractArchive(cutMidPath, join(parent, 't3')),
    /ended in the middle of a file entry|archive ended mid-block/,
  )
  assertNothingExtracted(parent, 't1')
  assertNothingExtracted(parent, 't2')
  assertNothingExtracted(parent, 't3')
})

await check('S7: tinta existenta, arhiva lipsa/format neacoperit, detectArchiveKind', async () => {
  const parent = join(tempRoot, 's7f')
  mkdirSync(parent, { recursive: true })
  mkdirSync(join(parent, 'target'), { recursive: true })
  const tar = buildTar([tarFile('a.txt', 'x')])
  const archive = join(parent, 'fx.tar.gz')
  writeFileSync(archive, gzipSync(tar))
  await assert.rejects(
    extractArchive(archive, join(parent, 'target')),
    /Target folder already exists/,
  )
  const rar = join(parent, 'fx.rar')
  writeFileSync(rar, 'not a real rar')
  await assert.rejects(
    extractArchive(rar, join(parent, 't2')),
    /Unsupported archive format/,
  )
  await assert.rejects(
    extractArchive(join(parent, 'nope.tar.gz'), join(parent, 't3')),
    /Archive not found/,
  )
  assert.equal(detectArchiveKind('a.tar.gz'), 'tar.gz')
  assert.equal(detectArchiveKind('a.TGZ'), 'tar.gz')
  assert.equal(detectArchiveKind('a.tar.zst'), 'tar.zst')
  assert.equal(detectArchiveKind('a.zip'), 'zip')
  assert.equal(detectArchiveKind('a.rar'), null)
  assert.equal(detectArchiveKind('a.tar.bz2'), null)
  assert.equal(detectArchiveKind(''), null)
})

await check('S7: regulile pure de siguranta (assertSafeEntryPath / assertSymlinkTargetInside)', () => {
  const folder = '/fx/target'
  assert.doesNotThrow(() => assertSafeEntryPath('pkg/a.txt', folder))
  assert.doesNotThrow(() => assertSafeEntryPath('a/b/c.txt', folder))
  assert.doesNotThrow(() => assertSafeEntryPath('pkg/', folder))
  for (const bad of ['../x', 'a/../../b', '/abs.txt', 'C:\\Windows\\x', '\\\\server\\share', '']) {
    assert.throws(() => assertSafeEntryPath(bad, folder), undefined, bad)
  }
  // control pozitiv: aceeasi functie accepta caiile sigure de mai sus
  assert.doesNotThrow(() => assertSymlinkTargetInside('hello.txt', 'pkg/link', folder))
  assert.doesNotThrow(() => assertSymlinkTargetInside('sub/../ok.txt', 'pkg/link', folder))
  assert.doesNotThrow(() => assertSymlinkTargetInside('/fx/target/pkg/real.txt', 'link', folder))
  assert.throws(
    () => assertSymlinkTargetInside('../../escape', 'pkg/link', folder),
    /leaves the extraction folder/,
  )
  assert.throws(
    () => assertSymlinkTargetInside('/usr/bin', 'link', folder),
    /leaves the extraction folder/,
  )
  assert.throws(() => assertSymlinkTargetInside('', 'link', folder), /has no target/)
})

await check('S7: zip cu tool-ul real (unzip) - extragere si symlink intern pastret', async () => {
  const available = await new Promise((resolve) => {
    execFile('unzip', ['-v'], (err) => resolve(!err))
  })
  if (!available) {
    skipped++
    console.log('SKIP  S7: zip cu tool-ul real (unzip nu este instalat pe aceasta masina)')
    return
  }
  const parent = join(tempRoot, 's7g')
  mkdirSync(parent, { recursive: true })
  const archive = join(parent, 'fx.zip')
  writeFileSync(
    archive,
    buildZip([
      { name: 'hello.txt', data: Buffer.from('hello zip') },
      { name: 'pkg/', dir: true },
      { name: 'pkg/inner.txt', data: Buffer.from('inner') },
      { name: 'link', symlinkTarget: 'hello.txt' },
    ]),
  )
  const target = join(parent, 'target')
  await extractArchive(archive, target)
  assert.equal(readFileSync(join(target, 'hello.txt'), 'utf8'), 'hello zip')
  assert.equal(readFileSync(join(target, 'pkg', 'inner.txt'), 'utf8'), 'inner')
  assert.equal(readlinkSync(join(target, 'link')), 'hello.txt')
})

await check('S7: zip - listarea se verifica inainte de extragere (fake exec, refusal)', async () => {
  const parent = join(tempRoot, 's7h')
  mkdirSync(parent, { recursive: true })
  const archive = join(parent, 'fx.zip')
  writeFileSync(archive, 'inert zip for the fake')
  // listarea intoarce cai periculoase: extragerea NU trebuie apelata
  const calls = []
  const execFileImpl = async (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd === 'unzip' && args[0] === '-Z') {
      return { ok: true, stdout: 'hello.txt\n../evil.txt\n', stderr: '' }
    }
    throw new Error('extract must not be called after a refused listing')
  }
  await assert.rejects(
    extractArchive(archive, join(parent, 'target'), { platform: 'linux', execFileImpl }),
    /"\.\." segments/,
  )
  assert.equal(calls.length, 1, 'doar listarea a fost apelata')
  assertNothingExtracted(parent, 'target')
  assert.ok(!existsSync(join(parent, 'evil.txt')))
  // cai absolute: acelasi refusal, inainte de extragere
  const calls2 = []
  const exec2 = async (cmd, args) => {
    calls2.push({ cmd, args })
    return { ok: true, stdout: '/abs.txt\n', stderr: '' }
  }
  await assert.rejects(
    extractArchive(archive, join(parent, 't2'), { platform: 'linux', execFileImpl: exec2 }),
    /absolute paths/,
  )
  assert.equal(calls2.length, 1)
  // tool-ul de listare esueaza: eroare explicita
  const failExec = async () => ({ ok: false, stdout: '', stderr: 'unzip: cannot find archive' })
  await assert.rejects(
    extractArchive(archive, join(parent, 't3'), { platform: 'linux', execFileImpl: failExec }),
    /Could not list fx\.zip/,
  )
})

await check('S7: zip - symlink care escape este prinde de auditul dupa extragere (fake)', async () => {
  const parent = join(tempRoot, 's7i')
  mkdirSync(parent, { recursive: true })
  const archive = join(parent, 'fx.zip')
  writeFileSync(archive, 'inert')
  const target = join(parent, 'target')
  const execFileImpl = async (cmd, args) => {
    if (cmd === 'unzip' && args[0] === '-Z') {
      // modul de listare arata doar numele, nu target-ul symlink-ului
      return { ok: true, stdout: 'link\n', stderr: '' }
    }
    if (cmd === 'unzip' && args[0] === '-q') {
      const dIdx = args.indexOf('-d')
      const destDir = args[dIdx + 1]
      symlinkSync('../../escape', join(destDir, 'link'))
      return { ok: true, stdout: '', stderr: '' }
    }
    return { ok: false, stdout: '', stderr: `unexpected ${cmd} ${args.join(' ')}` }
  }
  await assert.rejects(
    extractArchive(archive, target, { platform: 'linux', execFileImpl }),
    /leaves the extraction folder/,
  )
  assertNothingExtracted(parent, 'target')
})

await check('S7: zip pe win32/darwin foloseste tool-urile corecte, fara shell (fake exec)', async () => {
  const parent = join(tempRoot, 's7j')
  mkdirSync(parent, { recursive: true })
  const archive = join(parent, 'fx.zip')
  writeFileSync(archive, 'inert')
  const seen = []
  const execFileImpl = async (cmd, args) => {
    seen.push({ cmd, args })
    return { ok: true, stdout: 'a.txt\n', stderr: '' }
  }
  await extractArchive(archive, join(parent, 't-win'), { platform: 'win32', execFileImpl })
  assert.deepEqual(seen[0], { cmd: 'tar.exe', args: ['-tf', archive] })
  assert.equal(seen[1].cmd, 'tar.exe')
  assert.equal(seen[1].args[0], '-xf')
  assert.equal(seen[1].args[2], '-C')
  seen.length = 0
  await extractArchive(archive, join(parent, 't-mac'), { platform: 'darwin', execFileImpl })
  assert.deepEqual(seen[0], { cmd: 'tar', args: ['-tf', archive] })
  assert.equal(seen[1].cmd, 'ditto')
  assert.deepEqual(seen[1].args.slice(0, 3), ['-x', '-k', archive])
})

/* ================= review row 18: guards that the first version let through ================= */

/** Dupa un refuz: in afara tintei (in parinte) nu exista nimic in plus fata de `expected`. */
function assertParentHolds(parent, expected) {
  assert.deepEqual(readdirSync(parent).sort(), [...expected].sort(), 'nothing may be written next to the target')
}

await check('review F1: tar - nicio scriere printr-un symlink deja extras (lant l -> ., l/x -> ..)', async () => {
  const cases = [
    { tag: 'chain-write', entries: [tarSymlink('l', '.'), tarSymlink('l/x', '..'), tarFile('x/pwned', 'owned')] },
    { tag: 'file-over-symlink', entries: [tarFile('f', 'inside'), tarSymlink('z', 'f'), tarFile('z', 'overwrite')] },
    { tag: 'dir-through-symlink', entries: [tarDir('real'), tarSymlink('s', 'real'), tarDir('s/sub')] },
  ]
  for (const [i, c] of cases.entries()) {
    const dir = join(tempRoot, `rf1-${i}`)
    mkdirSync(dir, { recursive: true })
    const archive = join(dir, 'fx.tar.gz')
    writeFileSync(archive, gzipSync(buildTar(c.entries)))
    await assert.rejects(extractArchive(archive, join(dir, 'engines', 'v1')), /goes through the symlink/, c.tag)
    assertParentHolds(dir, ['fx.tar.gz', 'engines'])
    assertParentHolds(join(dir, 'engines'), [])
  }
})

await check('review F2: symlink care iese real din folder prin alt symlink - refuzat (tar, orice ordine)', async () => {
  const cases = [
    { tag: 'via-dot', entries: [tarSymlink('l', '.'), tarSymlink('a', 'l/..')] },
    { tag: 'dangling-first', entries: [tarSymlink('a', 'l/..'), tarSymlink('l', '.')] },
    { tag: 'absolute-inside', entries: [tarSymlink('a', '/fx/abs')] },
  ]
  for (const [i, c] of cases.entries()) {
    const dir = join(tempRoot, `rf2-${i}`)
    mkdirSync(dir, { recursive: true })
    const archive = join(dir, 'fx.tar.gz')
    writeFileSync(archive, gzipSync(buildTar(c.entries)))
    await assert.rejects(extractArchive(archive, join(dir, 'target')), /leaves the extraction folder|is absolute/, c.tag)
    assertNothingExtracted(dir, 'target')
  }
  // control pozitiv: lanturile legitime (bundle macOS, .so versionate) trec
  const dir = join(tempRoot, 'rf2-ok')
  mkdirSync(dir, { recursive: true })
  const archive = join(dir, 'fx.tar.gz')
  writeFileSync(archive, gzipSync(buildTar([
    tarDir('Fw/Versions/A/Headers'),
    tarFile('Fw/Versions/A/Headers/h.h', 'header'),
    tarSymlink('Fw/Versions/Current', 'A'),
    tarSymlink('Fw/Headers', 'Versions/Current/Headers'),
    tarFile('lib/libx.so.1.2', 'lib'),
    tarSymlink('lib/libx.so.1', 'libx.so.1.2'),
    tarSymlink('lib/libx.so', 'libx.so.1'),
    tarSymlink('lib/up', '../Fw/Headers'),
  ])))
  const target = join(dir, 'target')
  await extractArchive(archive, target)
  assert.equal(readFileSync(join(target, 'Fw', 'Headers', 'h.h'), 'utf8'), 'header')
  assert.equal(readFileSync(join(target, 'lib', 'libx.so'), 'utf8'), 'lib')
  assert.equal(readFileSync(join(target, 'lib', 'up', 'h.h'), 'utf8'), 'header')
})

await check('review F2: zip cu unzip real - symlink care iese prin alt symlink e prins de audit', async () => {
  const available = await new Promise((resolve) => {
    execFile('unzip', ['-v'], (err) => resolve(!err))
  })
  if (!available) {
    skipped++
    console.log('SKIP  review F2 zip (unzip nu este instalat pe aceasta masina)')
    return
  }
  const dir = join(tempRoot, 'rf2-zip')
  mkdirSync(dir, { recursive: true })
  const archive = join(dir, 'fx.zip')
  writeFileSync(archive, buildZip([
    { name: 'l', symlinkTarget: '.' },
    { name: 'a', symlinkTarget: 'l/..' },
  ]))
  await assert.rejects(extractArchive(archive, join(dir, 'target'), { platform: 'linux' }), /leaves the extraction folder/)
  assertNothingExtracted(dir, 'target')
})

await check('review F3: tar pastreaza bitii de executie, fara setuid si fara scriere pentru altii', async () => {
  const dir = join(tempRoot, 'rf3')
  mkdirSync(dir, { recursive: true })
  const withMode = (name, mode) => {
    const data = Buffer.from('#!/bin/sh\necho hi\n')
    const pad = Buffer.alloc(512)
    data.copy(pad)
    return Buffer.concat([tarHeader({ name, size: data.length, mode }), pad])
  }
  const archive = join(dir, 'fx.tar.gz')
  writeFileSync(archive, gzipSync(buildTar([
    withMode('bin/server', 0o755),
    withMode('bin/suid', 0o4777),
    withMode('lib/data', 0o666),
  ])))
  const target = join(dir, 'target')
  await extractArchive(archive, target)
  const modeOf = (p) => statSync(join(target, p)).mode & 0o7777
  assert.equal(modeOf('bin/server') & 0o111, 0o111, 'the engine binary must stay executable')
  assert.equal(modeOf('bin/suid') & 0o7000, 0, 'setuid/setgid/sticky are never kept')
  assert.equal(modeOf('bin/suid') & 0o022, 0, 'no group/other write')
  assert.equal(modeOf('lib/data') & 0o111, 0, 'a data file does not become executable')
})

await check('review F5: antete pax si GNU L mai lungi de un bloc se citesc intregi', async () => {
  const dir = join(tempRoot, 'rf5')
  mkdirSync(dir, { recursive: true })
  const longPath = `${'d'.repeat(200)}/${'e'.repeat(200)}/${'f'.repeat(200)}.txt` // > 512 octeti
  const record = paxRecord('path', longPath)
  assert.ok(record.length > 512, 'positive control: the pax data spans two blocks')
  const paxData = Buffer.alloc(Math.ceil(record.length / 512) * 512)
  record.copy(paxData)
  const gnuName = `${'g'.repeat(200)}/${'h'.repeat(200)}/${'i'.repeat(150)}.txt`
  const gnuBuf = Buffer.from(gnuName, 'utf8')
  assert.ok(gnuBuf.length > 512)
  const gnuData = Buffer.alloc(Math.ceil((gnuBuf.length + 1) / 512) * 512)
  gnuBuf.copy(gnuData)
  const archive = join(dir, 'fx.tar.gz')
  writeFileSync(archive, gzipSync(buildTar([
    tarHeader({ name: 'PaxHeader', size: record.length, typeFlag: 'x' }),
    paxData,
    tarFile('short1.txt', 'pax long'),
    tarHeader({ name: '././@LongLink', size: gnuBuf.length + 1, typeFlag: 'L' }),
    gnuData,
    tarFile('short2.txt', 'gnu long'),
  ])))
  const target = join(dir, 'target')
  await extractArchive(archive, target)
  assert.equal(readFileSync(join(target, longPath), 'utf8'), 'pax long')
  assert.equal(readFileSync(join(target, gnuName), 'utf8'), 'gnu long')
})

await check('review F4: Authorization/Cookie nu trec la un redirect catre alt origin', async () => {
  const realFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    seen.push({ url: u, headers: { ...(init?.headers ?? {}) } })
    if (u.startsWith('https://huggingface.co/r/')) {
      return new Response(null, { status: 302, headers: { location: 'https://us.aws.cdn.hf.co/signed/x?sig=1' } })
    }
    if (u.startsWith('https://us.aws.cdn.hf.co/')) {
      return new Response(null, { status: 302, headers: { location: 'https://huggingface.co/back' } })
    }
    return new Response('ok', { status: 200 })
  }
  try {
    const res = await fetchSource('https://huggingface.co/r/resolve/main/f', {
      headers: { Authorization: 'Bearer hf-fx', cookie: 'c=1', Range: 'bytes=5-' },
      testOrigin: null,
    })
    assert.equal(res.status, 200)
    assert.equal(seen.length, 3)
    assert.equal(seen[0].headers.Authorization, 'Bearer hf-fx', 'positive control: the first hop carries the token')
    assert.equal(seen[1].headers.Authorization, undefined, 'the CDN hop gets no token')
    assert.equal(seen[1].headers.cookie, undefined)
    assert.equal(seen[1].headers.Range, 'bytes=5-', 'Range still follows the redirect')
    assert.equal(seen[2].headers.Authorization, undefined, 'once dropped, the token stays dropped')
  } finally {
    globalThis.fetch = realFetch
  }
  assert.deepEqual(headersForHop({ Authorization: 'x', A: 'b' }, 'https://a', 'https://a'), { Authorization: 'x', A: 'b' })
  assert.deepEqual(headersForHop({ AUTHORIZATION: 'x', A: 'b' }, 'https://a', 'https://b'), { A: 'b' })
})

/* ================= row 19: setup-engines-core (§5, S8, runner vs fake engines) =================
 *
 * Nimic nu atinge retea reala sau motoare reale: release-urile/HF sunt servere
 * locale node:http prin PURR_SETUP_TEST_ORIGIN (ca in row 18), motoarele fake
 * sunt scripturi Node pe PORTURI LIBERE alese aici (niciodata 11434/8080, care
 * pot tine ale ownerului). Runnerul/managerul primesc tot ce e exterior pe
 * deps, deci codul de productie ruleaza identic in teste.
 */

const {
  findFreePort, waitUntilReady, generateApiKey, EngineRunner,
  ollamaServeCommand, llamacppServerCommand, OLLAMA_DEFAULT_PORT, LLAMACPP_PORT_START,
  strataLaunchCommand, strataStopCommand, basaltServeCommand, vllmServeCommand, buildBasaltConfig,
} = await import('../src/main/domains/setup/internal/runner.ts')
const {
  installOllama, installLlamacpp, resolveHfFileSha, downloadHfModel,
  pullOllamaModel, listOllamaModels, assertHfSource,
  OLLAMA_DARWIN_MESSAGE, installStrata, installBasalt, installVllm, installUv, resolveStrataBinary,
} = await import('../src/main/domains/setup/internal/installers.ts')
const {
  resolveUv, resolveVllmBinary, uvBinaryName, UV_OWNER, UV_REPO,
} = await import('../src/main/domains/setup/internal/uv.ts')
const managerMod = await import('../src/main/domains/setup/internal/manager.ts')
const {
  SetupManager, ProgressThrottler, PROGRESS_MIN_INTERVAL_MS,
  parseEnginePayload, parseDownloadPayload, parseStartPayload, parseRemovePayload, parseCancelPayload,
  resolveDownloadTarget, tcpPortInUse,
} = managerMod

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Un port liber pe 127.0.0.1 (listen(0), apoi close); portul de test al fake-urilor. */
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })
}

async function portAnswers(url, timeoutMs = 1500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    await res.body?.cancel().catch(() => undefined)
    return res
  } catch {
    return null
  }
}

/* ---- scripturile fake de motor (Node), scrise intr-un director temporal ---- */

const fakeEngineDir = mkdtempSync(join(tempRoot, 'fake-engines-'))

const FAKE_OLLAMA = join(fakeEngineDir, 'fake-ollama.mjs')
writeFileSync(FAKE_OLLAMA, [
  '// Fake Ollama: bound pe OLLAMA_HOST (host:port), ca documentat in docs.ollama.com/faq.md.',
  "import { createServer } from 'node:http'",
  "const host = process.env.OLLAMA_HOST || '127.0.0.1:0'",
  "const idx = host.lastIndexOf(':')",
  "const hostPart = host.slice(0, idx)",
  "const port = Number(host.slice(idx + 1))",
  "const exitAfter = Number(process.env.EXIT_AFTER_MS || 0)",
  "const server = createServer((req, res) => {",
  "  if (req.method === 'GET' && req.url === '/api/version') {",
  "    res.writeHead(200, { 'content-type': 'application/json' })",
  "    res.end(JSON.stringify({ version: '0.40.22-fake' }))",
  "    return",
  "  }",
  "  if (req.method === 'GET' && req.url === '/api/tags') {",
  "    res.writeHead(200, { 'content-type': 'application/json' })",
  "    res.end(JSON.stringify({ models: [{ name: 'fake-model:latest' }] }))",
  "    return",
  "  }",
  "  if (req.method === 'POST' && req.url === '/api/pull') {",
  "    let body = ''",
  "    req.on('data', (c) => { body += c })",
  "    req.on('end', () => {",
  "      const parsed = JSON.parse(body || '{}')",
  "      const model = String(parsed.model || 'unknown')",
  "      res.writeHead(200, { 'content-type': 'application/x-ndjson' })",
  "      const total = 1000",
  "      let completed = 0",
  "      const tickMs = Number(process.env.PULL_TICK_MS || 20)",
  "      res.write(JSON.stringify({ status: 'pulling manifest' }) + '\\n')",
  "      const tick = () => {",
  "        if (res.writableEnded || res.destroyed) return",
  "        completed += 250",
  "        res.write(JSON.stringify({ status: 'pulling ' + model, digest: 'sha256:abc', total: total, completed: Math.min(completed, total) }) + '\\n')",
  "        if (completed < total) setTimeout(tick, tickMs)",
  "        else res.end(JSON.stringify({ status: 'success' }) + '\\n')",
  "      }",
  "      setTimeout(tick, 5)",
  "      res.on('close', () => { /* clientul a plecat: pull-ul se opreste (row: cancel = abort) */ })",
  "    })",
  "    return",
  "  }",
  "  res.writeHead(404)",
  "  res.end()",
  "})",
  "server.listen(port, hostPart, () => {",
  "  console.log('fake ollama listening on ' + host)",
  "  if (process.env.EXIT_AT_START === '1') { console.log('boom before listening'); process.exit(3) }",
  "  if (exitAfter > 0) setTimeout(() => process.exit(1), exitAfter)",
  "})",
].join('\n'))

const FAKE_LLAMACPP = join(fakeEngineDir, 'fake-llamacpp.mjs')
writeFileSync(FAKE_LLAMACPP, [
  '// Fake llama-server: parsca --port/--api-key/-m din argv (flag-urile reale, tools/server/README.md).',
  "import { createServer } from 'node:http'",
  "const args = process.argv.slice(2)",
  "const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null }",
  "const port = Number(get('--port'))",
  "const apiKey = get('--api-key')",
  "const model = get('-m')",
  "const h503 = Number(process.env.HEALTH_503_TIMES || 0)",
  "const exitAfter = Number(process.env.EXIT_AFTER_MS || 0)",
  "const exitAtStart = process.env.EXIT_AT_START === '1'",
  "console.log('fake llama-server starting on port ' + port + ' model ' + model)",
  "if (exitAtStart) { console.log('boom before listening'); process.exit(3) }",
  "let healthHits = 0",
  "const server = createServer((req, res) => {",
  "  if (req.url === '/health') {",
  "    healthHits += 1",
  "    if (healthHits <= h503) {",
  "      res.writeHead(503, { 'content-type': 'application/json' })",
  "      res.end(JSON.stringify({ error: { code: 503, message: 'Loading model', type: 'unavailable_error' } }))",
  "      return",
  "    }",
  "    res.writeHead(200, { 'content-type': 'application/json' })",
  "    res.end(JSON.stringify({ status: 'ok' }))",
  "    return",
  "  }",
  "  if (req.method === 'GET' && req.url === '/v1/models') {",
  "    // tools/server/README.md: id = --alias, altfel calea data la -m",
  "    res.writeHead(200, { 'content-type': 'application/json' })",
  "    res.end(JSON.stringify({ object: 'list', data: [{ id: get('--alias') || model, object: 'model' }] }))",
  "    return",
  "  }",
  "  if (req.method === 'POST' && req.url === '/v1/chat/completions') {",
  "    const auth = req.headers.authorization || ''",
  "    if (!apiKey || auth !== 'Bearer ' + apiKey) {",
  "      res.writeHead(401, { 'content-type': 'application/json' })",
  "      res.end(JSON.stringify({ error: { message: 'invalid api key' } }))",
  "      return",
  "    }",
  "    res.writeHead(200, { 'content-type': 'application/json' })",
  "    res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }))",
  "    return",
  "  }",
  "  res.writeHead(404)",
  "  res.end()",
  "})",
  "server.listen(port, '127.0.0.1', () => {",
  "  console.log('fake llama-server listening')",
  "  if (exitAfter > 0) setTimeout(() => process.exit(1), exitAfter)",
  "})",
].join('\n'))

// Row 20: motoare fake pentru strata/basalt/vllm. Fiecare e un server Node pe un
// port liber (il primeste prin --port din buildCommand injectionat), niciodata
// 11434/8080. Formele raspunsurilor sunt cele OpenAI/Basalt documentate.
const FAKE_STRATA = join(fakeEngineDir, 'fake-strata.mjs')
writeFileSync(FAKE_STRATA, [
  '// Fake Strata server: binds --port, serves /v1/models (OpenAI shape, keyless - row 20 safe default).',
  "import { createServer } from 'node:http'",
  "const args = process.argv.slice(2)",
  "const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null }",
  "const port = Number(get('--port'))",
  "const family = get('--family')",
  "const model = get('--model')",
  "// `strata launch` needs both; a launch without them must not become a server",
  "if (!family || !model || family.startsWith('--') || model.startsWith('--')) { console.error('fake strata: launch needs --family and --model'); process.exit(2) }",
  "console.log('fake strata launch --family ' + family + ' --model ' + model)",
  "const server = createServer((req, res) => {",
  "  if (req.method === 'GET' && req.url === '/v1/models') {",
  "    res.writeHead(200, { 'content-type': 'application/json' })",
  "    res.end(JSON.stringify({ object: 'list', data: [{ id: family + '/' + model, object: 'model' }] }))",
  "    return",
  "  }",
  "  res.writeHead(404)",
  "  res.end()",
  "})",
  "server.listen(port, '127.0.0.1', () => { console.log('fake strata listening on ' + port) })",
].join('\n'))

const FAKE_BASALT = join(fakeEngineDir, 'fake-basalt.mjs')
writeFileSync(FAKE_BASALT, [
  '// Fake basalt server: binds --port, serves /health (503 loading -> 200 {loaded:true}).',
  "import { createServer } from 'node:http'",
  "const args = process.argv.slice(2)",
  "const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null }",
  "const port = Number(get('--port'))",
  "const h503 = Number(process.env.HEALTH_503_TIMES || 0)",
  "const h200Loading = Number(process.env.HEALTH_200_LOADING_TIMES || 0)",
  "let healthHits = 0",
  "console.log('fake basalt serve --config ' + get('--config') + ' --api-key-file ' + get('--api-key-file') + ' on port ' + port)",
  "const server = createServer((req, res) => {",
  "  if (req.url === '/health') {",
  "    healthHits += 1",
  "    if (healthHits <= h503) {",
  "      res.writeHead(503, { 'content-type': 'application/json' })",
  "      res.end(JSON.stringify({ loaded: false, percent: 42 }))",
  "      return",
  "    }",
  "    if (healthHits <= h503 + h200Loading) {",
  "      res.writeHead(200, { 'content-type': 'application/json' })",
  "      res.end(JSON.stringify({ loaded: false, percent: 60 }))",
  "      return",
  "    }",
  "    // docs/configuration/index.md:95 - 200 {loaded:true} cand modelul e incarcat",
  "    res.writeHead(200, { 'content-type': 'application/json' })",
  "    res.end(JSON.stringify({ loaded: true, percent: 100 }))",
  "    return",
  "  }",
  "  if (req.url === '/debug/health-hits') {",
  "    res.writeHead(200, { 'content-type': 'application/json' })",
  "    res.end(JSON.stringify({ hits: healthHits }))",
  "    return",
  "  }",
  "  res.writeHead(404)",
  "  res.end()",
  "})",
  "server.listen(port, '127.0.0.1', () => { console.log('fake basalt listening on ' + port) })",
].join('\n'))

const FAKE_VLLM = join(fakeEngineDir, 'fake-vllm.mjs')
writeFileSync(FAKE_VLLM, [
  '// Fake vLLM server: binds --port, serves /v1/models (OpenAI shape).',
  "import { createServer } from 'node:http'",
  "const args = process.argv.slice(2)",
  "const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null }",
  "const port = Number(get('--port'))",
  "const model = get('--model') || 'fx/model'",
  "console.log('fake vllm serve ' + model + ' on port ' + port)",
  "const server = createServer((req, res) => {",
  "  if (req.method === 'GET' && req.url === '/v1/models') {",
  "    res.writeHead(200, { 'content-type': 'application/json' })",
  "    res.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }))",
  "    return",
  "  }",
  "  res.writeHead(404)",
  "  res.end()",
  "})",
  "server.listen(port, '127.0.0.1', () => { console.log('fake vllm listening on ' + port) })",
].join('\n'))

/* ---- S8: port liber + health poll ---- */

await check('S8: findFreePort sari peste un port ocupat si intoarce un port libere', async () => {
  const busy = await freePort()
  const holder = createServer()
  await new Promise((res, rej) => {
    holder.once('error', rej)
    holder.listen(busy, '127.0.0.1', res)
  })
  try {
    const picked = await findFreePort({ startPort: busy, maxTries: 50 })
    // pozitii: portul ocupat NU e returnat; portul ales e efectiv bind-abil
    assert.notEqual(picked, busy, 'the busy port was returned')
    assert.ok(picked > busy && picked <= busy + 50, `picked ${picked} out of range`)
    const rebind = await new Promise((resolve) => {
      const s = createServer()
      s.once('error', () => resolve(false))
      s.listen(picked, '127.0.0.1', () => s.close(() => resolve(true)))
    })
    assert.ok(rebind, 'the picked port is not bindable')
  } finally {
    await new Promise((r) => holder.close(r))
  }
})

await check('S8: waitUntilReady raporteaza ready DOAR dupa 200 (503 => nu)', async () => {
  let hits = 0
  let saw200 = false
  const srv = await startFakeServer((_req, res) => {
    hits += 1
    if (hits <= 2) {
      // 503 "Loading model", forma din tools/server/README.md
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 503, message: 'Loading model' } }))
      return
    }
    saw200 = true
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok' }))
  })
  try {
    await waitUntilReady(`http://127.0.0.1:${srv.port}/health`, { intervalMs: 15, timeoutMs: 5000 })
    assert.ok(saw200, 'resolved before the 200 arrived')
    assert.ok(hits >= 3, `expected at least 3 polls, saw ${hits}`)
  } finally {
    await srv.close()
  }
})

await check('S8: waitUntilReady esueaza cu un eroare explicita la timeout', async () => {
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(503)
    res.end('{}')
  })
  try {
    await assert.rejects(
      waitUntilReady(`http://127.0.0.1:${srv.port}/health`, { intervalMs: 10, timeoutMs: 150 }),
      /did not become ready within/,
    )
  } finally {
    await srv.close()
  }
})

await check('S8: waitUntilReady cancelat arunca AbortError', async () => {
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(503)
    res.end('{}')
  })
  const ctrl = new AbortController()
  const p = waitUntilReady(`http://127.0.0.1:${srv.port}/health`, { intervalMs: 10, timeoutMs: 5000, signal: ctrl.signal })
  setTimeout(() => ctrl.abort(), 60)
  try {
    await assert.rejects(p, (e) => e.name === 'AbortError')
  } finally {
    await srv.close()
  }
})

await check('row 19: generateApiKey da chei distincte; porturile default sunt cele din plan', () => {
  const a = generateApiKey()
  const b = generateApiKey()
  assert.notEqual(a, b)
  assert.ok(a.length >= 32 && /^[A-Za-z0-9_-]+$/.test(a), `odd key ${a}`)
  assert.equal(OLLAMA_DEFAULT_PORT, 11434)
  assert.equal(LLAMACPP_PORT_START, 8090)
})

await check('row 19: comanda ollama poarta OLLAMA_HOST=127.0.0.1:<port>; llama-server portile din §5', () => {
  const o = ollamaServeCommand('/x/ollama', 11500)
  assert.deepEqual(o.args, ['serve'])
  assert.equal(o.env.OLLAMA_HOST, '127.0.0.1:11500')
  const l = llamacppServerCommand('/x/llama-server', { modelPath: '/m/x.gguf', port: 12345, context: 4096, apiKey: 'k' })
  assert.deepEqual(l.args, ['-m', '/m/x.gguf', '--host', '127.0.0.1', '--port', '12345', '-c', '4096', '--api-key', 'k'])
  const la = llamacppServerCommand('/x/llama-server', { modelPath: '/m/x.gguf', port: 12345, context: 4096, apiKey: 'k', alias: 'x' })
  assert.deepEqual(la.args.slice(-2), ['--alias', 'x'])
})

/* ---- runnerul against fake engines (porturi libere, niciodata 11434/8080) ---- */

await check('row 19: runnerul porneste un motor fake pe port liber, da logLines si il opreste', async () => {
  const port = await freePort()
  const runner = new EngineRunner()
  const logs = []
  try {
    const rec = await runner.start({
      engine: 'llamacpp',
      binary: process.execPath,
      args: [FAKE_LLAMACPP, '--port', String(port), '--api-key', 'k1', '-m', '/tmp/none.gguf', '-c', '8', '--host', '127.0.0.1'],
      env: { HEALTH_503_TIMES: '2' },
      port,
      readyUrl: `http://127.0.0.1:${port}/health`,
      intervalMs: 15,
      onLog: (l) => logs.push(l),
    })
    assert.ok(runner.has('llamacpp'))
    assert.equal(rec.baseUrl, `http://127.0.0.1:${port}`)
    assert.ok(logs.some((l) => l.includes('fake llama-server listening')), `logs: ${logs.join('|')}`)
    // logLine-limita de 500 de caractere e in runner (LOG_LINE_MAX_CHARS)
    assert.equal(await runner.stop('llamacpp'), true)
    assert.equal(await runner.stop('llamacpp'), false, 'a second stop has nothing to stop')
    assert.equal(runner.has('llamacpp'), false)
    // portul e liber dupa stop: copilul a fost omorat, nu lasat in urma
    const after = await portAnswers(`http://127.0.0.1:${port}/health`, 400)
    assert.equal(after, null)
  } finally {
    runner.killAllNow()
  }
})

await check('row 19: un crash are cel mult O repornire automata, apoi e raportat (§6)', async () => {
  const port = await freePort()
  const events = []
  const runner2 = new EngineRunner({ onEvent: (ev) => events.push(ev) })
  try {
    await runner2.start({
      engine: 'ollama',
      binary: process.execPath,
      args: [FAKE_OLLAMA],
      env: { OLLAMA_HOST: `127.0.0.1:${port}`, EXIT_AFTER_MS: '150' },
      port,
      readyUrl: `http://127.0.0.1:${port}/api/version`,
      intervalMs: 15,
    })
    // moare dupa ready: o repornire, apoi crash raportat
    const t0 = Date.now()
    while (events.length < 2 && Date.now() - t0 < 6000) await sleep(50)
    assert.equal(events.length, 2, `events: ${JSON.stringify(events)}`)
    assert.equal(events[0].kind, 'restart')
    assert.equal(events[1].kind, 'crashed')
    assert.ok(events[1].message.includes('not restart it in a loop'))
  } finally {
    runner2.killAllNow()
  }
})

await check('row 19: un copil care moare inainte de ready esueaza la start, cu ultima linie de log', async () => {
  const port = await freePort()
  const runner = new EngineRunner()
  try {
    await assert.rejects(
      runner.start({
        engine: 'ollama',
        binary: process.execPath,
        args: [FAKE_OLLAMA],
        env: { OLLAMA_HOST: `127.0.0.1:${port}`, EXIT_AT_START: '1' },
        port,
        readyUrl: `http://127.0.0.1:${port}/api/version`,
        intervalMs: 15,
        timeoutMs: 3000,
      }),
      /exited before becoming ready/,
    )
    assert.equal(runner.has('ollama'), false)
  } finally {
    runner.killAllNow()
  }
})

await check('owner 2026-12-17: an engine leads its own process group (a Ctrl+C in the terminal does not reach it); stop ends its helpers too', async () => {
  if (process.platform === 'win32') return
  const { execFileSync } = await import('node:child_process')
  const dir = mkdtempSync(join(tmpdir(), 'purr-grp-'))
  const helperPidFile = join(dir, 'helper.pid')
  const fake = join(dir, 'engine.mjs')
  writeFileSync(fake, `
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const h = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(helperPidFile)}, String(h.pid))
createServer((q, r) => r.end('ok')).listen(Number(process.argv[2]), '127.0.0.1')
`)
  const port = await freePort()
  const runner = new EngineRunner()
  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  try {
    const rec = await runner.start({
      engine: 'strata', binary: process.execPath, args: [fake, String(port)], port,
      readyUrl: `http://127.0.0.1:${port}/`, intervalMs: 15, logFile: join(dir, 'engine.log'),
    })
    const pid = rec.child?.pid ?? rec.pid
    assert.ok(Number.isInteger(pid), `no pid on the running record: ${Object.keys(rec)}`)
    const pgid = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)]).toString().trim())
    assert.equal(pgid, pid, 'the engine is not the leader of its own process group')
    const ourPgid = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)]).toString().trim())
    assert.notEqual(pgid, ourPgid, 'the engine shares purr\'s process group')
    let helper = 0
    for (let i = 0; i < 100 && !helper; i++) { await sleep(20); try { helper = Number(readFileSync(helperPidFile, 'utf8')) } catch {} }
    assert.ok(helper > 0 && alive(helper), 'the fake engine did not start its helper')
    assert.equal(await runner.stop('strata'), true)
    for (let i = 0; i < 100 && alive(helper); i++) await sleep(20)
    assert.equal(alive(helper), false, 'the helper outlived the stop')
  } finally {
    runner.killAllNow()
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ---- instalatoare: release fake + arhive fixture, prin PURR_SETUP_TEST_ORIGIN ---- */

function tarFileMode(name, content, mode) {
  const data = Buffer.from(String(content), 'utf8')
  const head = tarHeader({ name, size: data.length, typeFlag: '0', mode })
  const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512)
  data.copy(pad)
  return Buffer.concat([head, pad])
}

function fakeGithubRelease(assets, tagName, extra = {}) {
  return JSON.stringify({ tag_name: tagName, prerelease: false, body: '', assets, ...extra })
}

await check('row 19: installOllama extrage layout-ul tar documentat in engines/ollama/<tag>', async () => {
  clearReleaseCache()
  const tar = buildTar([
    tarDir('bin/'),
    tarFileMode('bin/ollama', '#!/bin/sh\nexit 0\n', 0o755),
    tarDir('lib/'),
    tarFile('lib/ollama/libx.so', 'fake lib'),
  ])
  const zst = await zstdBuffer(tar)
  const digest = `sha256:${sha256Hex(zst)}`
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/repos/ollama/ollama/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'ollama-linux-amd64.tar.zst', digest, size: zst.length, browser_download_url: 'https://github.com/ollama/ollama/releases/download/v9.9.9/ollama-linux-amd64.tar.zst' },
      ], 'v9.9.9'))
      return
    }
    if (req.url === '/ollama/ollama/releases/download/v9.9.9/ollama-linux-amd64.tar.zst') {
      // content-length explicit: GitHub il trimite mereu, fake-ul il respecta
      res.writeHead(200, { 'content-type': 'application/zstd', 'content-length': String(zst.length) })
      res.end(zst)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'ollama-install-'))
  try {
    const phases = []
    const result = await withTestOrigin(srv.port, () =>
      installOllama({
        enginesDir,
        hardware: hw({ platform: 'linux', arch: 'x64', gpus: [] }),
        signal: new AbortController().signal,
        testOrigin: `http://127.0.0.1:${srv.port}`,
        onProgress: (phase, message, bytes) => phases.push({ phase, message, bytes }),
      }),
    )
    assert.equal(result.version, 'v9.9.9')
    // layout-ul documentat (docs.ollama.com/linux: tar x -C /usr => bin/ + lib/)
    assert.ok(existsSync(join(enginesDir, 'ollama', 'v9.9.9', 'bin', 'ollama')), 'bin/ollama missing')
    assert.ok(existsSync(join(enginesDir, 'ollama', 'v9.9.9', 'lib', 'ollama', 'libx.so')))
    assert.ok(result.binary.endsWith(join('bin', 'ollama')))
    // succesiunea de faze (repetatile 'download' din progress-ul de bytes nu schimba ordinea)
    assert.deepEqual([...new Set(phases.map((p) => p.phase))], ['queued', 'download', 'verify', 'extract', 'done'])
    assert.ok(phases.some((p) => p.bytes && p.bytes.total > 0), 'no byte progress emitted')
    // staging-ul de download nu ramane dupa install
    assert.equal(existsSync(join(enginesDir, 'ollama', '.staging')), false)
  } finally {
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 19: installOllama pe macOS cere instalarea manuala, fara niciun request (R10)', async () => {
  clearReleaseCache()
  const srv = await startFakeServer(() => {
    throw new Error('no request expected on darwin')
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'ollama-darwin-'))
  try {
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        installOllama({
          enginesDir,
          hardware: hw({ platform: 'darwin', arch: 'arm64', gpus: [{ vendor: 'apple', name: 'M1', vramMiB: 0 }] }),
          signal: new AbortController().signal,
          testOrigin: `http://127.0.0.1:${srv.port}`,
          onProgress: () => undefined,
        }),
      ),
      (e) => e.message === OLLAMA_DARWIN_MESSAGE,
    )
    assert.equal(srv.requests.length, 0)
    assert.equal(OLLAMA_DARWIN_MESSAGE, 'Install Ollama from ollama.com, then press Retry')
  } finally {
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 19: un digest gresit la install =>Checksum mismatch, nimic extras (§8)', async () => {
  clearReleaseCache()
  const tar = buildTar([tarDir('bin/'), tarFileMode('bin/ollama', 'x', 0o755)])
  const zst = await zstdBuffer(tar)
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/repos/ollama/ollama/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'ollama-linux-amd64.tar.zst', digest: `sha256:${'b'.repeat(64)}`, size: zst.length, browser_download_url: 'https://github.com/ollama/ollama/releases/download/v9.9.9/ollama-linux-amd64.tar.zst' },
      ], 'v9.9.9'))
      return
    }
    res.writeHead(200)
    res.end(zst)
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'ollama-bad-'))
  try {
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        installOllama({
          enginesDir,
          hardware: hw({ platform: 'linux', arch: 'x64', gpus: [] }),
          signal: new AbortController().signal,
          testOrigin: `http://127.0.0.1:${srv.port}`,
          onProgress: () => undefined,
        }),
      ),
      (e) => e.message === CHECKSUM_MISMATCH_MESSAGE,
    )
    // §8: "Checksum mismatch -> file deleted, error, no unpack, no run"
    assert.equal(existsSync(join(enginesDir, 'ollama', 'v9.9.9')), false)
  } finally {
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 19: installLlamacpp alege CUDA by driver, flatten-eaza folderul-top si fuzioneaza cudart', async () => {
  clearReleaseCache()
  const binTar = buildTar([
    tarDir('llama-b999-bin-ubuntu-cuda-12.8-x64/'),
    tarFileMode('llama-b999-bin-ubuntu-cuda-12.8-x64/llama-server', '#!/bin/sh\nexit 0\n', 0o755),
    tarFile('llama-b999-bin-ubuntu-cuda-12.8-x64/ggml-cuda.so', 'fake'),
  ])
  const cudartTar = buildTar([
    tarDir('cudart-llama-b999-bin-ubuntu-cuda-12.8-x64/'),
    tarFile('cudart-llama-b999-bin-ubuntu-cuda-12.8-x64/cudart.so', 'fake cudart'),
  ])
  // digest-ul publicationii e al fisierului descarcat: tar-ul GZIP-uit, nu tar-ul brut
  const binGz = gzipSync(binTar)
  const cudartGz = gzipSync(cudartTar)
  const binDigest = `sha256:${sha256Hex(binGz)}`
  const cudartDigest = `sha256:${sha256Hex(cudartGz)}`
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/repos/ggml-org/llama.cpp/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'nightly-tag.txt', digest: `sha256:${'c'.repeat(64)}`, browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/v1.1.1/nightly-tag.txt' },
      ], 'v1.1.1'))
      return
    }
    if (req.url === '/ggml-org/llama.cpp/releases/download/v1.1.1/nightly-tag.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('b999')
      return
    }
    if (req.url === '/repos/ggml-org/llama.cpp/releases/tags/b999') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'llama-b999-bin-ubuntu-cuda-12.8-x64.tar.gz', digest: binDigest, size: binTar.length, browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b999/llama-b999-bin-ubuntu-cuda-12.8-x64.tar.gz' },
        { name: 'cudart-llama-b999-bin-ubuntu-cuda-12.8-x64.tar.gz', digest: cudartDigest, size: cudartTar.length, browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b999/cudart-llama-b999-bin-ubuntu-cuda-12.8-x64.tar.gz' },
        { name: 'llama-b999-bin-ubuntu-x64.tar.gz', digest: `sha256:${'d'.repeat(64)}`, browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b999/llama-b999-bin-ubuntu-x64.tar.gz' },
      ], 'b999', { prerelease: true }))
      return
    }
    if (req.url === '/ggml-org/llama.cpp/releases/download/b999/llama-b999-bin-ubuntu-cuda-12.8-x64.tar.gz') {
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(binGz.length) })
      res.end(binGz)
      return
    }
    if (req.url === '/ggml-org/llama.cpp/releases/download/b999/cudart-llama-b999-bin-ubuntu-cuda-12.8-x64.tar.gz') {
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(cudartGz.length) })
      res.end(cudartGz)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'llamacpp-install-'))
  try {
    const result = await withTestOrigin(srv.port, () =>
      installLlamacpp({
        enginesDir,
        // driver 570 => familia CUDA 12 (decizia row 18 §5)
        hardware: hw({ platform: 'linux', arch: 'x64', gpus: [{ vendor: 'nvidia', name: 'RTX 3060', vramMiB: 12288, driver: '570.85' }] }),
        signal: new AbortController().signal,
        testOrigin: `http://127.0.0.1:${srv.port}`,
        onProgress: () => undefined,
      }),
    )
    assert.equal(result.version, 'b999')
    const root = join(enginesDir, 'llamacpp', 'b999')
    // folderul-top al arhivei a fost flatten-uit: binarul e la radacina, unde
    // detectia (engines.ts) il gaseste
    assert.ok(existsSync(join(root, 'llama-server')), 'llama-server missing at the version root')
    assert.ok(existsSync(join(root, 'ggml-cuda.so')))
    // arhiva cudart a fost fuzionata in aceeasi tinta
    assert.ok(existsSync(join(root, 'cudart.so')), 'cudart.so not merged')
    assert.equal(existsSync(`${root}.merge-1`), false)
  } finally {
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 20: strata/basalt/vllm nu mai refuza "not available yet"; portile de suport valideaza hardware', async () => {
  // hardware CPU-only (fara NVIDIA): Basalt/vLLM nu sunt suportate -> refuza cu
  // unsupportedReasonFor (row 20), nu cu "not available yet" (row 19)
  const cpu = hw()
  const sup = makeManager({ hardware: async () => cpu })
  try {
    for (const engine of ['basalt', 'vllm']) {
      const reason = unsupportedReasonFor(engine, cpu)
      assert.ok(reason && !/not available yet/.test(reason), `no reason for ${engine}`)
      const { taskId } = sup.mgr.install(engine)
      const err = await waitForPhase(sup.progress, taskId, 'error')
      assert.ok((err.message ?? '').includes(reason), `install ${engine}: ${err.message}`)
      assert.ok(!/not available yet/.test(err.message ?? ''), err.message)
      const { taskId: startId } = sup.mgr.start(engine)
      const startErr = await waitForPhase(sup.progress, startId, 'error')
      assert.ok((startErr.message ?? '').includes(reason), `start ${engine}: ${startErr.message}`)
      assert.ok(!/not available yet/.test(startErr.message ?? ''), startErr.message)
    }
  } finally {
    sup.mgr.stopEnginesNow()
  }
  // Strata nu e gate-uit de hardware in row 20: start fara model cere un model,
  // nu refuza "not available yet"
  const strataMgr = makeManager({})
  try {
    const { taskId } = strataMgr.mgr.start('strata')
    const err = await waitForPhase(strataMgr.progress, taskId, 'error')
    assert.ok(!/not available yet/.test(err.message ?? ''), err.message)
    assert.ok(/needs a model/.test(err.message ?? ''), err.message)
  } finally {
    strataMgr.mgr.stopEnginesNow()
  }
  // un download strata din catalog nu mai e refuzat cu "not available yet";
  // cu strata neinstalat (home + PATH temporale) e cerut install-ul intai
  const dlHome = mkdtempSync(join(tempRoot, 'dl-strata-home-'))
  const dlPath = mkdtempSync(join(tempRoot, 'dl-strata-path-'))
  const dlMgr = makeManager({
    homeDir: dlHome,
    pathEnv: dlPath,
    catalog: () => [catEntry({ id: 'f-strata-x', engine: 'strata', label: 'X', source: { kind: 'strata', family: 'fx', model: 'SQ-1' } })],
  })
  try {
    const { taskId } = dlMgr.mgr.download({ modelId: 'f-strata-x' })
    const err = await waitForPhase(dlMgr.progress, taskId, 'error')
    assert.ok(!/not available yet/.test(err.message ?? ''), err.message)
    assert.ok(/not installed|install it first/.test(err.message ?? ''), err.message)
  } finally {
    dlMgr.mgr.stopEnginesNow()
    rmSync(dlHome, { recursive: true, force: true })
    rmSync(dlPath, { recursive: true, force: true })
  }
})

/* ---- Hugging Face: sha din tree API + download ---- */

await check('row 19: resolveHfFileSha ia sha256 din tree API (lfs.oid, §0.7)', async () => {
  const oid = 'a'.repeat(64)
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/api/models/fx/repo/tree/main') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([
        { type: 'directory', path: 'sub' },
        { type: 'file', path: 'm.gguf', size: 5, lfs: { oid, size: 5 } },
        { type: 'file', path: 'nolfs.gguf', size: 5 },
      ]))
      return
    }
    res.writeHead(404)
    res.end()
  })
  try {
    const sha = await withTestOrigin(srv.port, () => resolveHfFileSha('fx/repo', 'm.gguf', { testOrigin: `http://127.0.0.1:${srv.port}` }))
    assert.equal(sha, oid)
    // un fisier lipsa din tree: eroare explicita, niciodata un sha ghicit
    await assert.rejects(
      withTestOrigin(srv.port, () => resolveHfFileSha('fx/repo', 'gone.gguf', { testOrigin: `http://127.0.0.1:${srv.port}` })),
      /was not found in the Hugging Face repository/,
    )
    // decizia 4: fara hash publicat, nu se download-eaza
    await assert.rejects(
      withTestOrigin(srv.port, () => resolveHfFileSha('fx/repo', 'nolfs.gguf', { testOrigin: `http://127.0.0.1:${srv.port}` })),
      /no published SHA-256/,
    )
  } finally {
    await srv.close()
  }
})

await check('row 19: un repo gated (401) cere tokenul Hugging Face (§8)', async () => {
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(401)
    res.end('{}')
  })
  try {
    await assert.rejects(
      withTestOrigin(srv.port, () => resolveHfFileSha('fx/gated', 'm.gguf', { testOrigin: `http://127.0.0.1:${srv.port}` })),
      (e) => e.message === 'This model needs a Hugging Face token',
    )
  } finally {
    await srv.close()
  }
})

await check('row 19: downloadHfModel pune fisierul in modelsDir cu sha verificat; cai periculoase refuzate', async () => {
  const bytes = Buffer.from('GGUF-fixture-bytes')
  const sha = sha256Hex(bytes)
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/fx/repo/resolve/main/m.gguf') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) })
      res.end(bytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const modelsDir = mkdtempSync(join(tempRoot, 'models-'))
  try {
    const dest = await withTestOrigin(srv.port, () =>
      downloadHfModel({
        repo: 'fx/repo',
        file: 'm.gguf',
        sha256: sha,
        modelsDir,
        signal: new AbortController().signal,
        onProgress: () => undefined,
        testOrigin: `http://127.0.0.1:${srv.port}`,
      }),
    )
    assert.equal(dest, join(modelsDir, 'm.gguf'))
    assert.deepEqual(readFileSync(dest), bytes)
    // un file cu path traversal e refuzat inainte de orice request
    assert.throws(() => assertHfSource('fx/repo', '../evil.gguf'), /Invalid Hugging Face file path/)
    assert.throws(() => assertHfSource('not-a-repo', 'm.gguf'), /Invalid Hugging Face repository/)
    assert.equal(srv.requests.filter((r) => r.url.includes('evil')).length, 0)
  } finally {
    await srv.close()
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

/* ---- pull Ollama: progres, cancel, erori ---- */

function startPullServer(handlerExtra = {}) {
  return startFakeServer((req, res, state) => {
    if (req.method === 'POST' && req.url === '/api/pull') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        state.pulls = state.pulls ?? []
        state.pulls.push(parsed)
        if (handlerExtra.errorLine) {
          res.writeHead(200, { 'content-type': 'application/x-ndjson' })
          res.end(JSON.stringify({ error: handlerExtra.errorLine }) + '\n')
          return
        }
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        const total = 1000
        let completed = 0
        res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n')
        const tick = () => {
          if (res.writableEnded || res.destroyed) return
          completed += 250
          res.write(JSON.stringify({ status: 'pulling ' + parsed.model, digest: 'sha256:abc', total, completed: Math.min(completed, total) }) + '\n')
          if (completed < total) setTimeout(tick, handlerExtra.tickMs ?? 5)
          else res.end(JSON.stringify({ status: 'success' }) + '\n')
        }
        setTimeout(tick, 2)
      })
      return
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: [{ name: 'fake-model:latest' }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
}

await check('row 19: pullOllamaModel streaming: faze din status, bytes din completed/total', async () => {
  const srv = await startPullServer()
  try {
    const events = []
    await withTestOrigin(srv.port, () =>
      pullOllamaModel({
        baseUrl: `http://127.0.0.1:${srv.port}`,
        tag: 'fx-model:latest',
        signal: new AbortController().signal,
        onEvent: (ev) => events.push(ev),
      }),
    )
    const statuses = events.map((e) => e.status)
    assert.ok(statuses.includes('pulling manifest'), statuses.join('|'))
    assert.ok(statuses.includes('success'))
    const layer = events.find((e) => typeof e.total === 'number')
    assert.ok(layer && layer.total === 1000, 'no total seen')
    assert.ok(events.some((e) => e.completed === 1000), 'completed never reached total')
    // cererea a purtat body-ul documentat { model } (docs.ollama.com/api/pull.md)
    assert.deepEqual(srv.pulls, [{ model: 'fx-model:latest' }])
  } finally {
    await srv.close()
  }
})

await check('row 19: cancel-ul unui pull opreste cererea (AbortError); /api/tags da starea partiala', async () => {
  const srv = await startPullServer({ tickMs: 120 })
  const ctrl = new AbortController()
  try {
    const p = pullOllamaModel({
      baseUrl: `http://127.0.0.1:${srv.port}`,
      tag: 'fx-model:latest',
      signal: ctrl.signal,
      onEvent: () => {
        // dupa primul eveniment de progres, se cere cancelarea
        if (!ctrl.signal.aborted) setTimeout(() => ctrl.abort(), 5)
      },
    })
    await assert.rejects(p, (e) => e.name === 'AbortError')
    // row: dupa cancel, managerul citeste /api/tags (starea partiala)
    const names = await listOllamaModels(`http://127.0.0.1:${srv.port}`)
    assert.deepEqual(names, ['fake-model:latest'])
  } finally {
    await srv.close()
  }
})

await check('row 19: un rand "error" din pull esueaza cu mesajul serverului', async () => {
  const srv = await startPullServer({ errorLine: 'manifest not found' })
  try {
    await assert.rejects(
      pullOllamaModel({
        baseUrl: `http://127.0.0.1:${srv.port}`,
        tag: 'fx-model:latest',
        signal: new AbortController().signal,
        onEvent: () => undefined,
      }),
      /manifest not found/,
    )
  } finally {
    await srv.close()
  }
})

/* ---- managerul: task-uri, endpoint-uri, selectie model, stop/remove ---- */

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

function makeManager(overrides = {}) {
  const settings = overrides.settings ?? baseSettings()
  const progress = { events: [] }
  const deps = {
    enginesDir: overrides.enginesDir ?? mkdtempSync(join(tempRoot, 'mgr-engines-')),
    modelsDir: overrides.modelsDir ?? (() => mkdtempSync(join(tempRoot, 'mgr-models-'))),
    getSettings: () => settings,
    setSettings: (next) => {
      settings.endpoints = next.endpoints
      settings.defaultModel = next.defaultModel
      settings.hfToken = next.hfToken
      return settings
    },
    sendProgress: (p) => progress.events.push(p),
    hardware: overrides.hardware ?? (async () => hw()),
    probePort: overrides.probePort ?? (async () => null),
    catalog: overrides.catalog ?? (() => []),
    ...(overrides.ollamaBaseUrl ? { ollamaBaseUrl: overrides.ollamaBaseUrl } : {}),
    ...(overrides.ollamaPort ? { ollamaPort: overrides.ollamaPort } : {}),
    ...(overrides.buildCommand ? { buildCommand: overrides.buildCommand } : {}),
    ...(overrides.portInUse ? { portInUse: overrides.portInUse } : {}),
    ...(overrides.testOrigin !== undefined ? { testOrigin: overrides.testOrigin } : {}),
    ...(overrides.findPort ? { findPort: overrides.findPort } : {}),
    ...(overrides.apiKey ? { apiKey: overrides.apiKey } : {}),
    ...(overrides.strataBaseUrl ? { strataBaseUrl: overrides.strataBaseUrl } : {}),
    ...(overrides.strataPort !== undefined ? { strataPort: overrides.strataPort } : {}),
    ...(overrides.homeDir ? { homeDir: overrides.homeDir } : {}),
    ...(overrides.xdgDataHome ? { xdgDataHome: overrides.xdgDataHome } : {}),
    ...(overrides.pathEnv ? { pathEnv: overrides.pathEnv } : {}),
    ...(overrides.localAppData ? { localAppData: overrides.localAppData } : {}),
    ...(overrides.vllmBinary ? { vllmBinary: overrides.vllmBinary } : {}),
    ...(overrides.strataStopTimeoutMs !== undefined ? { strataStopTimeoutMs: overrides.strataStopTimeoutMs } : {}),
  }
  const mgr = new SetupManager(deps)
  return { mgr, settings, progress, deps }
}

// row 39 (owner answer 2): the manager's default bases keep the production
// ports when PURR_TEST_PROBE_PORTS is set but PURR_TEST_HIDDEN is NOT; with
// hidden mode they move to the fakes' actual ports; injected deps win over
// both (the unit tests inject free ports there).
await check('row 39: manager ollamaBase/strataBase honour the probe override only with PURR_TEST_HIDDEN=1', async () => {
  const savedProbe = process.env.PURR_TEST_PROBE_PORTS
  const savedHidden = process.env.PURR_TEST_HIDDEN
  try {
    process.env.PURR_TEST_PROBE_PORTS = '11434=41234,1234=41235,8080=41236'
    delete process.env.PURR_TEST_HIDDEN
    const { mgr } = makeManager({})
    // no hidden mode: the override is not honoured, the production ports stand
    assert.strictEqual(mgr['ollamaBase'](), 'http://127.0.0.1:11434')
    assert.strictEqual(mgr['strataBase'](), 'http://127.0.0.1:8080')
    // with hidden mode the bases move to the fakes' actual ports
    process.env.PURR_TEST_HIDDEN = '1'
    assert.strictEqual(mgr['ollamaBase'](), 'http://127.0.0.1:41234')
    assert.strictEqual(mgr['strataBase'](), 'http://127.0.0.1:41236')
    // an injected dep wins over both (tests inject free ports)
    const { mgr: mgrInjected } = makeManager({ ollamaBaseUrl: 'http://127.0.0.1:49999', strataBaseUrl: 'http://127.0.0.1:49998' })
    assert.strictEqual(mgrInjected['ollamaBase'](), 'http://127.0.0.1:49999')
    assert.strictEqual(mgrInjected['strataBase'](), 'http://127.0.0.1:49998')
    // and with no override env at all, the defaults stand
    delete process.env.PURR_TEST_PROBE_PORTS
    const { mgr: mgrPlain } = makeManager({})
    assert.strictEqual(mgrPlain['ollamaBase'](), 'http://127.0.0.1:11434')
    assert.strictEqual(mgrPlain['strataBase'](), 'http://127.0.0.1:8080')
  } finally {
    if (savedProbe === undefined) delete process.env.PURR_TEST_PROBE_PORTS
    else process.env.PURR_TEST_PROBE_PORTS = savedProbe
    if (savedHidden === undefined) delete process.env.PURR_TEST_HIDDEN
    else process.env.PURR_TEST_HIDDEN = savedHidden
  }
})

async function waitForPhase(progress, taskId, phase, timeoutMs = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const hit = progress.events.find((e) => e.taskId === taskId && e.phase === phase)
    if (hit) return hit
    await sleep(25)
  }
  const seen = progress.events.filter((e) => e.taskId === taskId).map((e) => e.phase).join(',')
  throw new Error(`no '${phase}' phase for ${taskId} within ${timeoutMs}ms (saw: ${seen})`)
}

const FX19_CATALOG = [
  {
    id: 'fx-gguf',
    engine: 'llamacpp',
    label: 'Fx GGUF',
    sizeBytes: 100,
    minVramMiB: 0,
    minRamMiB: 0,
    context: 4096,
    source: { kind: 'hf', repo: 'fx/repo', file: 'm.gguf', sha256: 'e'.repeat(64) },
    sourceUrl: 'https://huggingface.co/api/models/fx/repo/tree/main',
    checkedAt: '2026-12-15',
  },
  {
    id: 'fx-ollama',
    engine: 'ollama',
    label: 'Fx Ollama',
    sizeBytes: 100,
    minVramMiB: 0,
    minRamMiB: 0,
    context: 2048,
    source: { kind: 'ollama', tag: 'fx-model:latest' },
    sourceUrl: 'https://registry.ollama.ai/v2/library/fx/manifests/latest',
    checkedAt: '2026-12-15',
  },
]

await check('row 19: start llamacpp inregistreaza endpoint-ul cu cheia si selecteaza modelul (§5)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-ll-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'mgr-ll-models-'))
  // un "llama.cpp instalat de purr": binar exec in engines/llamacpp/<tag>/
  mkdirSync(join(enginesDir, 'llamacpp', 'b1'), { recursive: true })
  writeFileSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), 0o755)
  writeFileSync(join(modelsDir, 'm.gguf'), 'fixture')
  const { mgr, settings, progress } = makeManager({
    enginesDir,
    modelsDir: () => modelsDir,
    catalog: () => FX19_CATALOG,
    buildCommand: (_engine, ctx) => ({
      binary: process.execPath,
      args: [FAKE_LLAMACPP, '--port', String(ctx.port), '--api-key', ctx.apiKey ?? '', '-m', ctx.modelPath ?? '', '-c', String(ctx.context ?? 0)],
      env: { HEALTH_503_TIMES: '1' },
    }),
  })
  try {
    const { taskId } = mgr.start('llamacpp', 'fx-gguf')
    await waitForPhase(progress, taskId, 'done')
    // §5: endpoint manual in Settings.endpoints, apiKey inclus (§1.7)
    const ep = settings.endpoints.find((e) => e.id === 'purr:llamacpp')
    assert.ok(ep, 'no purr:llamacpp endpoint registered')
    assert.equal(ep.kind, 'openai')
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(ep.baseUrl), ep.baseUrl)
    assert.ok(ep.apiKey && ep.apiKey.length >= 32, 'no api key on the endpoint')
    // selectia modelului: defaultModel = numele GGUF fara extensie
    assert.equal(settings.defaultModel, 'm')
    // cheia endpoint-ului functioneaza pe serverul fake (Bearer)
    const ok = await fetch(`${ep.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ep.apiKey}` },
      body: '{}',
    })
    assert.equal(ok.status, 200)
    const bad = await fetch(`${ep.baseUrl}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer grea' }, body: '{}' })
    assert.equal(bad.status, 401)
    // stop = il omoara pe copilul pornit de purr (§5)
    assert.equal(await mgr.stop('llamacpp'), true)
    assert.equal(await mgr.stop('llamacpp'), false)
    assert.equal(await portAnswers(`${ep.baseUrl}/health`, 400), null)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('row 19: start llamacpp fara model downloadat e refuzat explicit', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-ll2-'))
  mkdirSync(join(enginesDir, 'llamacpp', 'b1'), { recursive: true })
  writeFileSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), 'x')
  chmodSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), 0o755)
  const { mgr, progress } = makeManager({ enginesDir, modelsDir: () => mkdtempSync(join(tempRoot, 'mgr-ll2m-')), catalog: () => FX19_CATALOG })
  try {
    const { taskId } = mgr.start('llamacpp', 'fx-gguf')
    const err = await waitForPhase(progress, taskId, 'error')
    assert.ok(/not downloaded yet/.test(err.message ?? ''), err.message)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 21: probe-ul managerului completeaza statusurile din registrul runner-ului (motoarele pornite de purr apar ca running)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-probe-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'mgr-probe-m-'))
  mkdirSync(join(enginesDir, 'llamacpp', 'b1'), { recursive: true })
  writeFileSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), 0o755)
  writeFileSync(join(modelsDir, 'm.gguf'), 'fixture')
  const { mgr, progress } = makeManager({
    enginesDir,
    modelsDir: () => modelsDir,
    catalog: () => FX19_CATALOG,
    buildCommand: (_engine, ctx) => ({
      binary: process.execPath,
      args: [FAKE_LLAMACPP, '--port', String(ctx.port), '--api-key', ctx.apiKey ?? '', '-m', ctx.modelPath ?? '', '-c', String(ctx.context ?? 0)],
      env: { HEALTH_503_TIMES: '1' },
    }),
  })
  try {
    // inainte de start: instalat de purr, dar nu ruleaza
    const before = await mgr.probe()
    const rowBefore = before.engines.find((e) => e.id === 'llamacpp')
    assert.equal(rowBefore?.installed, 'purr')
    assert.equal(rowBefore?.running, false)
    const { taskId } = mgr.start('llamacpp', 'fx-gguf')
    await waitForPhase(progress, taskId, 'done')
    // dupa start: registrul runner-ului completeaza statusul (port dinamic,
    // niciodata 11434/8080 - README item (e))
    const after = await mgr.probe()
    const rowAfter = after.engines.find((e) => e.id === 'llamacpp')
    assert.equal(rowAfter?.running, true)
    const port = Number(new URL(String(rowAfter?.baseUrl)).port)
    assert.ok(port >= 8090 && port !== 11434 && port !== 8080, String(rowAfter?.baseUrl))
    assert.equal(await mgr.stop('llamacpp'), true)
    const stopped = await mgr.probe()
    assert.equal(stopped.engines.find((e) => e.id === 'llamacpp')?.running, false)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('row 19: un server Ollama existent pe port e folosit ca atare, niciodata inlocuit (row)', async () => {
  const srv = await startFakeServer((_req, res) => {
    // forma Ollama: /api/tags raspunde (defaultProbePort din engines.ts)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ models: [] }))
  })
  const port = srv.port
  const { mgr, settings, progress } = makeManager({
    ollamaBaseUrl: `http://127.0.0.1:${port}`,
    probePort: async (base) => (base === `http://127.0.0.1:${port}` ? 'ollama' : null),
  })
  try {
    const { taskId } = mgr.start('ollama')
    const done = await waitForPhase(progress, taskId, 'done')
    assert.ok(/already running/.test(done.message ?? ''), done.message)
    const ep = settings.endpoints.find((e) => e.id === 'purr:ollama')
    assert.ok(ep && ep.kind === 'ollama' && ep.baseUrl === `http://127.0.0.1:${port}`)
    // nimic pornit de purr: serverul existent nu e copilul nostru
    assert.equal(mgr['runner'].has('ollama'), false)
    assert.equal(await mgr.stop('ollama'), false)
    // serverul ownerului/triling traieste mai departe
    assert.ok(await portAnswers(`http://127.0.0.1:${port}/api/tags`))
  } finally {
    await srv.close()
  }
})

await check('row 19: un port tinut de alt server e raportat, nu omorat (§8)', async () => {
  const srv = await startFakeServer((_req, res) => {
    // un server OpenAI-compatible oarecare: /v1/models raspunde, /api/tags nu
    if (_req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const port = srv.port
  const { mgr, progress } = makeManager({
    ollamaBaseUrl: `http://127.0.0.1:${port}`,
    probePort: async (base) => (base === `http://127.0.0.1:${port}` ? 'openai' : null),
  })
  try {
    const { taskId } = mgr.start('ollama')
    const err = await waitForPhase(progress, taskId, 'error')
    assert.ok(/already used by another server/.test(err.message ?? ''), err.message)
    assert.ok(/purr will not stop it/.test(err.message ?? ''), err.message)
    // serverul strain nu a fost atins: inca raspunde
    assert.ok(await portAnswers(`http://127.0.0.1:${port}/v1/models`))
  } finally {
    await srv.close()
  }
})

await check('row 19: start ollama porneste copilul cu OLLAMA_HOST si il opreste la stop', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-ol-'))
  // instalarea de purr urmeaza layout-ul tar documentat: bin/ollama (row 19)
  mkdirSync(join(enginesDir, 'ollama', 'v1', 'bin'), { recursive: true })
  writeFileSync(join(enginesDir, 'ollama', 'v1', 'bin', 'ollama'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(enginesDir, 'ollama', 'v1', 'bin', 'ollama'), 0o755)
  const port = await freePort()
  const { mgr, settings, progress } = makeManager({
    enginesDir,
    // portul tintei e liber (nimic nu-l asculta): existingOllamaServer nu-l gaseste,
    // deci copilul e pornit pe el; niciodata 11434 (row)
    ollamaBaseUrl: `http://127.0.0.1:${port}`,
    ollamaPort: port,
    buildCommand: (engine, ctx) => {
      // comanda implicita (OLLAMA_HOST in env), binarul inlocuit cu fake-ul
      const cmd = ollamaServeCommand(ctx.binary, ctx.port)
      return { ...cmd, binary: process.execPath, args: [FAKE_OLLAMA] }
    },
  })
  try {
    const { taskId } = mgr.start('ollama')
    await waitForPhase(progress, taskId, 'done')
    const ep = settings.endpoints.find((e) => e.id === 'purr:ollama')
    assert.ok(ep && ep.kind === 'ollama' && ep.baseUrl === `http://127.0.0.1:${port}`)
    // fake-ul s-a legat pe OLLAMA_HOST primit de copil: portul chiar raspunde
    assert.ok(await portAnswers(`http://127.0.0.1:${port}/api/version`))
    assert.equal(await mgr.stop('ollama'), true)
    assert.equal(await portAnswers(`http://127.0.0.1:${port}/api/version`, 400), null)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 19: download ollama cere un server pornit; cu server, progress pe task', async () => {
  // fara server: refuz explicit (port liber, nimic sa asculte; niciodata 11434)
  const deadPort = await freePort()
  const a = makeManager({ catalog: () => FX19_CATALOG, ollamaBaseUrl: `http://127.0.0.1:${deadPort}`, portInUse: async () => false })
  try {
    const { taskId } = a.mgr.download({ modelId: 'fx-ollama' })
    const err = await waitForPhase(a.progress, taskId, 'error')
    assert.ok(/Ollama is not running/.test(err.message ?? ''), err.message)
  } finally {
    a.mgr.stopEnginesNow()
  }
  // cu server fake pe port: pull-ulmerge si progress-ul apar pe task
  const srv = await startPullServer()
  const b = makeManager({
    ollamaBaseUrl: `http://127.0.0.1:${srv.port}`,
    probePort: async () => 'ollama',
    catalog: () => FX19_CATALOG,
  })
  try {
    const { taskId } = b.mgr.download({ modelId: 'fx-ollama' })
    await waitForPhase(b.progress, taskId, 'download')
    await waitForPhase(b.progress, taskId, 'done')
    assert.ok(srv.pulls && srv.pulls[0] && srv.pulls[0].model === 'fx-model:latest')
  } finally {
    await srv.close()
    b.mgr.stopEnginesNow()
  }
})

await check('row 19: modelul de catalog foloseste sha256 din catalog; custom din tree API', async () => {
  const bytes = Buffer.from('real-file-bytes')
  const realSha = sha256Hex(bytes)
  const treeOid = 'f'.repeat(64) // tree API minte: alt hash decat fisierul real
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/api/models/fx/repo/tree/main') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([{ type: 'file', path: 'm.gguf', size: bytes.length, lfs: { oid: treeOid, size: bytes.length } }]))
      return
    }
    if (req.url === '/fx/repo/resolve/main/m.gguf') {
      res.writeHead(200, { 'content-length': String(bytes.length) })
      res.end(bytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const modelsDir = mkdtempSync(join(tempRoot, 'mgr-hf-'))
  const catalog = [
    { ...FX19_CATALOG[0], source: { kind: 'hf', repo: 'fx/repo', file: 'm.gguf', sha256: realSha } },
  ]
  const { mgr, progress } = makeManager({
    modelsDir: () => modelsDir,
    catalog: () => catalog,
    testOrigin: `http://127.0.0.1:${srv.port}`,
  })
  try {
    // catalog: sha-ul din catalog (realSha) -> succes, desi tree API ar da alt oid
    const t1 = mgr.download({ modelId: 'fx-gguf' })
    await waitForPhase(progress, t1.taskId, 'done')
    assert.deepEqual(readFileSync(join(modelsDir, 'm.gguf')), bytes)
    rmSync(join(modelsDir, 'm.gguf'), { force: true })
    // custom: sha-ul vine din tree API (treeOid) => mismatch cu fisierul real
    const t2 = mgr.download({ custom: { kind: 'hf', repo: 'fx/repo', file: 'm.gguf', sha256: '' } })
    const err = await waitForPhase(progress, t2.taskId, 'error')
    assert.equal(err.message, CHECKSUM_MISMATCH_MESSAGE)
  } finally {
    mgr.stopEnginesNow()
    await srv.close()
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('row 19: cancel-ul unui download pastreaza .part si raporteaza cancelled (§4.1, §8)', async () => {
  const bytes = Buffer.alloc(200_000, 7)
  const sha = sha256Hex(bytes)
  // server care trimite corpul incet: cancelul apuca mijlocul
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(200, { 'content-length': String(bytes.length) })
    let off = 0
    const chunk = () => {
      if (off >= bytes.length || res.writableEnded || res.destroyed) return
      const next = Math.min(off + 2000, bytes.length)
      res.write(bytes.subarray(off, next))
      off = next
      setTimeout(chunk, 10)
    }
    chunk()
  })
  const modelsDir = mkdtempSync(join(tempRoot, 'mgr-cancel-'))
  const catalog = [{ ...FX19_CATALOG[0], source: { kind: 'hf', repo: 'fx/repo', file: 'm.gguf', sha256: sha } }]
  const { mgr, progress } = makeManager({
    modelsDir: () => modelsDir,
    catalog: () => catalog,
    testOrigin: `http://127.0.0.1:${srv.port}`,
  })
  try {
    const { taskId } = mgr.download({ modelId: 'fx-gguf' })
    // asteapta primii bytes, apoi cancel
    const t0 = Date.now()
    while (Date.now() - t0 < 5000) {
      const ev = progress.events.find((e) => e.taskId === taskId && e.phase === 'download' && (e.bytesDone ?? 0) > 0)
      if (ev) break
      await sleep(10)
    }
    assert.equal(mgr.cancel(taskId), true)
    await waitForPhase(progress, taskId, 'cancelled')
    assert.equal(mgr.cancel(taskId), false, 'a finished task cannot be cancelled again')
    // §4.1: .part ramane pentru reluare
    assert.ok(existsSync(join(modelsDir, 'm.gguf.part')), 'the .part was not kept')
    assert.equal(existsSync(join(modelsDir, 'm.gguf')), false)
  } finally {
    mgr.stopEnginesNow()
    await srv.close()
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('Ollama AMD: the ROCm add-on merges over the base install (folders merged, the binary kept)', async () => {
  const { mergeTreeOver } = await import('../src/main/domains/setup/internal/installCommon.ts')
  const root = mkdtempSync(join(tmpdir(), 'purr-merge-'))
  const target = join(root, 'target')
  const addon = join(root, 'addon')
  mkdirSync(join(target, 'bin'), { recursive: true })
  mkdirSync(join(target, 'lib', 'ollama', 'cuda'), { recursive: true })
  writeFileSync(join(target, 'bin', 'ollama'), 'binary')
  writeFileSync(join(target, 'lib', 'ollama', 'shared.so'), 'old')
  mkdirSync(join(addon, 'lib', 'ollama', 'rocm'), { recursive: true })
  writeFileSync(join(addon, 'lib', 'ollama', 'rocm', 'libggml-hip.so'), 'rocm')
  writeFileSync(join(addon, 'lib', 'ollama', 'shared.so'), 'new')
  mergeTreeOver(addon, target)
  assert.equal(readFileSync(join(target, 'bin', 'ollama'), 'utf8'), 'binary', 'the base binary stays')
  assert.equal(readFileSync(join(target, 'lib', 'ollama', 'rocm', 'libggml-hip.so'), 'utf8'), 'rocm')
  assert.ok(existsSync(join(target, 'lib', 'ollama', 'cuda')), 'the base folders stay')
  assert.equal(readFileSync(join(target, 'lib', 'ollama', 'shared.so'), 'utf8'), 'new', 'a file in both: the add-on wins, like tar x')
  rmSync(root, { recursive: true, force: true })
})

await check('row 19: remove sterge doar ce a instalat purr (§8); un model Ollama trece prin serverul Ollama (owner 2026-12-17)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-rm-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'mgr-rm-models-'))
  mkdirSync(join(enginesDir, 'llamacpp', 'b1'), { recursive: true })
  writeFileSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), 'x')
  chmodSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), 0o755)
  writeFileSync(join(modelsDir, 'm.gguf'), 'x')
  const { mgr } = makeManager({ enginesDir, modelsDir: () => modelsDir, catalog: () => FX19_CATALOG })
  try {
    // motor instalat de purr: folderul dispare
    assert.equal(await mgr.remove({ engine: 'llamacpp' }), true)
    assert.equal(existsSync(join(enginesDir, 'llamacpp')), false)
    // model hf de catalog: fisierul din modelsDir dispare
    assert.equal(await mgr.remove({ modelId: 'fx-gguf' }), true)
    assert.equal(existsSync(join(modelsDir, 'm.gguf')), false)
    // owner 2026-12-17: any Ollama model can be deleted, through Ollama's own
    // server; with Ollama off purr says so instead of touching any file
    await assert.rejects(mgr.remove({ modelId: 'fx-ollama' }), /Ollama is not running/)
    // model necunoscut: refuz, niciodata ghicit
    await assert.rejects(mgr.remove({ modelId: 'nu-exista' }), /Unknown model id/)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

/* ---- progres throttled (§2.2) ---- */

await check('row 19: progresul e throttled la 4/s per task, dar schimbarile de faza pleca imediat', async () => {
  assert.equal(PROGRESS_MIN_INTERVAL_MS, 250)
  const sent = []
  const t = new ProgressThrottler((p) => sent.push(p))
  const mk = (phase, bytesDone) => ({ taskId: 't1', kind: 'download-model', phase, ...(bytesDone !== undefined ? { bytesDone } : {}) })
  // schimbare de faza: imediat
  t.emit(mk('queued'))
  assert.equal(sent.length, 1)
  // 20 de update-uri de progres in acelasi interval: cel mult 1 + o trailing
  for (let i = 1; i <= 20; i++) t.emit(mk('download', i * 10))
  assert.equal(sent.length, 2, `expected the queued + the first download, saw ${sent.length}`)
  assert.equal(sent[1].bytesDone, 10)
  await sleep(320)
  assert.equal(sent.length, 3, 'the trailing update was not sent')
  assert.equal(sent[2].bytesDone, 200, 'the trailing update does not carry the latest snapshot')
  // o faza terminala pleca imediat, si dupa terminal throttler-ul se goleste
  t.emit(mk('done'))
  assert.equal(sent.length, 4)
  t.dispose()
})

/* ---- validarea payload-urilor (G19 adanceste in test-guards.mjs) ---- */

await check('row 19: payload-urile IPC rau formate sunt refuzate in main', async () => {
  assert.throws(() => parseEnginePayload({ engine: 'nvidia' }, 'setup:install'), /unknown engine/)
  assert.throws(() => parseEnginePayload('ollama', 'setup:install'), /Invalid setup:install payload/)
  assert.deepEqual(parseEnginePayload({ engine: 'ollama' }, 'setup:install'), { engine: 'ollama' })
  assert.throws(() => parseDownloadPayload(null), /Invalid setup download payload/)
  assert.throws(() => parseDownloadPayload({ modelId: 'x', custom: { kind: 'ollama', tag: 'a:1' } }), /exclusive/)
  assert.throws(() => parseDownloadPayload({ custom: { kind: 'ollama', tag: '!!bad' } }), /invalid Ollama tag/)
  assert.throws(() => parseDownloadPayload({ custom: { kind: 'hf', repo: 'fx/repo', file: '../e.gguf' } }), /invalid file path/)
  assert.throws(() => parseDownloadPayload({ custom: { kind: 'hf', repo: 'x', file: 'm.gguf' } }), /unknown Hugging Face repository/)
  // row 20: un source strata bine-format e acceptat (nu mai e refuzat "not available yet")
  assert.deepEqual(parseDownloadPayload({ custom: { kind: 'strata', family: 'f', model: 'm' } }), { custom: { kind: 'strata', family: 'f', model: 'm' } })
  assert.throws(() => parseDownloadPayload({ custom: { kind: 'strata', family: '', model: 'm' } }), /invalid strata family/)
  assert.throws(() => parseDownloadPayload({ custom: { kind: 'strata', family: 'f', model: 'bad model' } }), /invalid strata model/)
  assert.throws(() => parseStartPayload({ engine: 'ollama', modelId: 5 }), /modelId must be/)
  assert.throws(() => parseRemovePayload({ engine: 'ollama', modelId: 'x' }), /exclusive/)
  assert.throws(() => parseCancelPayload({}), /Invalid setup cancel payload/)
  // pozitii: payload-urile valide trec
  assert.deepEqual(parseDownloadPayload({ modelId: 'fx' }), { modelId: 'fx' })
  assert.deepEqual(parseDownloadPayload({ custom: { kind: 'ollama', tag: 'a:1' } }), { custom: { kind: 'ollama', tag: 'a:1' } })
  assert.deepEqual(parseRemovePayload({ modelId: 'fx' }), { modelId: 'fx' })
  // resolveDownloadTarget: un id de catalog necunoscut e refuzat (G19), cunoscut rezolva
  assert.throws(() => resolveDownloadTarget({ modelId: 'nu-exista' }, FX19_CATALOG), /Unknown model id/)
  const r = resolveDownloadTarget({ modelId: 'fx-gguf' }, FX19_CATALOG)
  assert.equal(r.engine, 'llamacpp')
  assert.equal(r.fromCatalog, true)
  // tcpPortInUse: un port tinut => true, unul liber => false (positiv + negativ)
  const holder = createServer()
  await new Promise((res, rej) => {
    holder.once('error', rej)
    holder.listen(0, '127.0.0.1', res)
  })
  try {
    const heldPort = holder.address().port
    assert.equal(await tcpPortInUse(`http://127.0.0.1:${heldPort}`), true)
    const freeOnes = await freePort()
    assert.equal(await tcpPortInUse(`http://127.0.0.1:${freeOnes}`), false)
  } finally {
    await new Promise((r) => holder.close(r))
  }
})

await check('row 19: un arhiva fara binarul sau cu layout necunoscut e refuzata, niciodata ghicit (§8)', async () => {
  clearReleaseCache()
  const tar = buildTar([tarFile('random.txt', 'not an engine')])
  const zst = await zstdBuffer(tar)
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/repos/ollama/ollama/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'ollama-linux-amd64.tar.zst', digest: `sha256:${sha256Hex(zst)}`, size: zst.length, browser_download_url: 'https://github.com/ollama/ollama/releases/download/v9.9.9/ollama-linux-amd64.tar.zst' },
      ], 'v9.9.9'))
      return
    }
    res.writeHead(200, { 'content-length': String(zst.length) })
    res.end(zst)
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'ollama-layout-'))
  try {
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        installOllama({
          enginesDir,
          hardware: hw({ platform: 'linux', arch: 'x64', gpus: [] }),
          signal: new AbortController().signal,
          testOrigin: `http://127.0.0.1:${srv.port}`,
          onProgress: () => undefined,
        }),
      ),
      /refusing to guess the layout/,
    )
    // §8: "no guessing" - nimic nu ramane instalat
    assert.equal(existsSync(join(enginesDir, 'ollama', 'v9.9.9', 'ollama')), false)
    // review 1 F3: nici folderul de versiune (o jumatate de motor) si nici staging-ul
    assert.equal(existsSync(join(enginesDir, 'ollama', 'v9.9.9')), false, 'a half-installed engines/ollama/v9.9.9 was left behind')
    assert.equal(existsSync(join(enginesDir, 'ollama', '.staging')), false, 'the staging folder was left behind')
    // si un Retry nu e blocat de un folder ramas de la o incercare veche: aceeasi eroare, nu "Target folder already exists"
    mkdirSync(join(enginesDir, 'ollama', 'v9.9.9', 'leftover'), { recursive: true })
    await assert.rejects(
      withTestOrigin(srv.port, () =>
        installOllama({
          enginesDir,
          hardware: hw({ platform: 'linux', arch: 'x64', gpus: [] }),
          signal: new AbortController().signal,
          testOrigin: `http://127.0.0.1:${srv.port}`,
          onProgress: () => undefined,
        }),
      ),
      /refusing to guess the layout/,
    )
  } finally {
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 19: stopEnginesNow omoara motoarele pornite (mecanismul hook-ului de quit)', async () => {
  const port = await freePort()
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-quit-'))
  mkdirSync(join(enginesDir, 'ollama', 'v1', 'bin'), { recursive: true })
  writeFileSync(join(enginesDir, 'ollama', 'v1', 'bin', 'ollama'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(enginesDir, 'ollama', 'v1', 'bin', 'ollama'), 0o755)
  const { mgr, progress } = makeManager({
    enginesDir,
    ollamaBaseUrl: `http://127.0.0.1:${port}`,
    ollamaPort: port,
    buildCommand: (_engine, ctx) => {
      const cmd = ollamaServeCommand(ctx.binary, ctx.port)
      return { ...cmd, binary: process.execPath, args: [FAKE_OLLAMA] }
    },
  })
  try {
    const { taskId } = mgr.start('ollama')
    await waitForPhase(progress, taskId, 'done')
    assert.ok(await portAnswers(`http://127.0.0.1:${port}/api/version`))
    mgr.stopEnginesNow()
    assert.equal(await portAnswers(`http://127.0.0.1:${port}/api/version`, 400), null)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 19: logLines au limita de 500 de caractere (§6: output capped)', async () => {
  const port = await freePort()
  const runner = new EngineRunner()
  const logs = []
  try {
    await assert.rejects(
      runner.start({
        engine: 'ollama',
        binary: process.execPath,
        args: ['-e', 'console.log("x".repeat(600))'],
        port,
        readyUrl: `http://127.0.0.1:${port}/api/version`,
        intervalMs: 15,
        timeoutMs: 3000,
        onLog: (l) => logs.push(l),
      }),
      /exited before becoming ready/,
    )
    assert.ok(logs.length > 0, 'no log line captured')
    for (const l of logs) {
      assert.ok(l.length <= 500, `log line of ${l.length} chars exceeded the cap`)
    }
  } finally {
    runner.killAllNow()
  }
})

/* ---- review 1 (row 19) ---- */

// un proces e viu? (kill 0 nu trimite nimic, doar verifica)
function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// un "llama.cpp instalat de purr" + un model descarcat, pentru testele de start
function llamaFixture(prefix) {
  const enginesDir = mkdtempSync(join(tempRoot, `${prefix}-e-`))
  const modelsDir = mkdtempSync(join(tempRoot, `${prefix}-m-`))
  mkdirSync(join(enginesDir, 'llamacpp', 'b1'), { recursive: true })
  writeFileSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(enginesDir, 'llamacpp', 'b1', 'llama-server'), 0o755)
  writeFileSync(join(modelsDir, 'm.gguf'), 'fixture')
  return { enginesDir, modelsDir }
}

await check('review 1 F1: doua start-uri simultane nu lasa un copil orfan; stop in timpul pornirii il omoara', async () => {
  const { enginesDir, modelsDir } = llamaFixture('r1f1')
  const pids = []
  const { mgr, progress } = makeManager({
    enginesDir,
    modelsDir: () => modelsDir,
    catalog: () => FX19_CATALOG,
    buildCommand: (_engine, ctx) => ({
      binary: process.execPath,
      args: [FAKE_LLAMACPP, '--port', String(ctx.port), '--api-key', ctx.apiKey ?? '', '-m', ctx.modelPath ?? ''],
      env: { HEALTH_503_TIMES: '4' },
    }),
  })
  const origStart = mgr['runner'].start.bind(mgr['runner'])
  mgr['runner'].start = async (spec) => {
    const p = origStart(spec)
    p.catch(() => undefined)
    // pid-ul copilului, din registrul runnerului, imediat dupa spawn
    await sleep(0)
    for (const r of mgr['runner']['live'].values()) if (!pids.includes(r.child.pid)) pids.push(r.child.pid)
    return p
  }
  try {
    const a = mgr.start('llamacpp', 'fx-gguf')
    const b = mgr.start('llamacpp', 'fx-gguf')
    const phases = await Promise.all([
      Promise.race([waitForPhase(progress, a.taskId, 'done'), waitForPhase(progress, a.taskId, 'error')]),
      Promise.race([waitForPhase(progress, b.taskId, 'done'), waitForPhase(progress, b.taskId, 'error')]),
    ]).catch(() => null)
    const terminal = [a, b].map((t) => progress.events.find((e) => e.taskId === t.taskId && (e.phase === 'done' || e.phase === 'error')))
    assert.equal(terminal.filter((e) => e?.phase === 'done').length, 1, `exactly one start succeeds: ${JSON.stringify(terminal)}`)
    assert.ok(terminal.some((e) => e?.phase === 'error' && /already started/.test(e.message ?? '')), JSON.stringify(terminal))
    void phases
    assert.equal(pids.length, 1, `only one child spawned, saw ${pids.length}`)
    mgr.stopEnginesNow()
    await sleep(300)
    for (const pid of pids) assert.equal(pidAlive(pid), false, `child ${pid} survived stopEnginesNow`)
  } finally {
    mgr.stopEnginesNow()
    for (const pid of pids) if (pidAlive(pid)) process.kill(pid)
  }
  // stop() cat timp copilul inca se incarca (503): copilul moare, taskul e anulat
  const runner = new EngineRunner()
  const port = await freePort()
  const startP = runner.start({
    engine: 'llamacpp',
    binary: process.execPath,
    args: [FAKE_LLAMACPP, '--port', String(port)],
    env: { HEALTH_503_TIMES: '1000' },
    port,
    readyUrl: `http://127.0.0.1:${port}/health`,
    intervalMs: 20,
    timeoutMs: 10000,
  })
  await sleep(300)
  const child = [...runner['live'].values()][0]?.child
  assert.ok(child, 'the starting child is not tracked by the runner')
  assert.equal(await runner.stop('llamacpp'), true, 'stop must reach a child that is still starting')
  await assert.rejects(startP, (e) => e.name === 'AbortError')
  assert.equal(pidAlive(child.pid), false)
  rmSync(enginesDir, { recursive: true, force: true })
  rmSync(modelsDir, { recursive: true, force: true })
})

await check('review 1 F5/F6: binar lipsa esueaza imediat; un port tinut de alt proces nu e luat drept motorul pornit', async () => {
  const runner = new EngineRunner()
  const port = await freePort()
  const t0 = Date.now()
  await assert.rejects(
    runner.start({ engine: 'llamacpp', binary: join(tempRoot, 'no-such-llama-server'), args: [], port, readyUrl: `http://127.0.0.1:${port}/health`, timeoutMs: 20000 }),
    /could not be started.*ENOENT/,
  )
  assert.ok(Date.now() - t0 < 5000, `a missing binary waited ${Date.now() - t0} ms (the readiness timeout) instead of failing at spawn`)
  // un server strain care raspunde 200 pe /health tine portul: runnerul refuza,
  // nu porneste nimic si nu il atinge
  const foreign = await startFakeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"status":"ok"}')
  })
  let spawned = false
  try {
    await assert.rejects(
      runner.start({
        engine: 'llamacpp',
        binary: process.execPath,
        args: ['-e', 'require("fs").writeFileSync(process.argv[1], "x"); setTimeout(() => process.exit(1), 2000)', join(tempRoot, 'r1f6-spawned')],
        port: foreign.port,
        readyUrl: `http://127.0.0.1:${foreign.port}/health`,
        intervalMs: 20,
        timeoutMs: 5000,
      }),
      /already used by another process/,
    )
    spawned = existsSync(join(tempRoot, 'r1f6-spawned'))
    assert.equal(spawned, false, 'a child was spawned onto a port held by another process')
    assert.equal(runner.has('llamacpp'), false)
    assert.ok(await portAnswers(`http://127.0.0.1:${foreign.port}/health`), 'the foreign server was touched')
  } finally {
    runner.killAllNow()
    await foreign.close()
  }
})

await check('review 1 F2: un motor pornit de purr nu depinde de un pipe catre purr (keepEnginesRunning supravietuieste quit-ului)', async () => {
  // "purr" = un proces Node separat care porneste motorul prin EngineRunner, cu
  // logFile ca in manager, si apoi iese fara sa-l opreasca (quit cu keepEnginesRunning)
  const dir = mkdtempSync(join(tempRoot, 'r1f2-'))
  const port = await freePort()
  const chatty = join(dir, 'chatty-engine.mjs')
  writeFileSync(chatty, [
    "import { createServer } from 'node:http'",
    'const port = Number(process.argv[2])',
    "setInterval(() => console.error('engine log ' + Date.now()), 50)",
    "createServer((_q, r) => { console.log('request'); r.writeHead(200); r.end('{}') }).listen(port, '127.0.0.1')",
  ].join('\n'))
  const parent = join(dir, 'fake-purr.mjs')
  const runnerUrl = new URL('../src/main/domains/setup/internal/runner.ts', import.meta.url).href
  writeFileSync(parent, [
    "import { registerHooks } from 'node:module'",
    "registerHooks({ resolve(s, c, n) { try { return n(s, c) } catch (e) { if (s.startsWith('.') && !/\\.(ts|mjs|json)$/.test(s)) return n(s + '.ts', c); throw e } } })",
    `const { EngineRunner } = await import(${JSON.stringify(runnerUrl)})`,
    'const lines = []',
    'const r = new EngineRunner()',
    `const rec = await r.start({ engine: 'llamacpp', binary: process.execPath, args: [${JSON.stringify(chatty)}, '${port}'], port: ${port}, readyUrl: 'http://127.0.0.1:${port}/health', intervalMs: 20, logFile: ${JSON.stringify(join(dir, 'logs', 'llamacpp.log'))}, onLog: (l) => lines.push(l) })`,
    'await new Promise((res) => setTimeout(res, 400))',
    "console.log(JSON.stringify({ pid: rec.child.pid, logLines: lines.length }))",
    'process.exit(0)',
  ].join('\n'))
  const out = await new Promise((resolve, reject) => {
    execFile(process.execPath, [parent], { timeout: 20000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
  })
  const info = JSON.parse(out.trim().split('\n').pop())
  try {
    assert.ok(info.logLines > 0, 'no logLine was read from the log file')
    await sleep(800)
    assert.equal(pidAlive(info.pid), true, 'the engine died once purr quit (it wrote to a closed pipe)')
    assert.ok(await portAnswers(`http://127.0.0.1:${port}/health`), 'the kept engine no longer answers')
  } finally {
    if (pidAlive(info.pid)) process.kill(info.pid)
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('review 1 F4: modelul selectat dupa start llamacpp e exact id-ul din /v1/models', async () => {
  const { enginesDir, modelsDir } = llamaFixture('r1f4')
  const { mgr, settings, progress } = makeManager({
    enginesDir,
    modelsDir: () => modelsDir,
    catalog: () => FX19_CATALOG,
    // comanda de productie (llamacppServerCommand), doar binarul inlocuit cu fake-ul
    buildCommand: (_engine, ctx) => {
      const cmd = llamacppServerCommand(ctx.binary, { modelPath: ctx.modelPath, port: ctx.port, context: ctx.context, apiKey: ctx.apiKey, alias: ctx.alias })
      return { binary: process.execPath, args: [FAKE_LLAMACPP, ...cmd.args], env: {} }
    },
  })
  try {
    const { taskId } = mgr.start('llamacpp', 'fx-gguf')
    await waitForPhase(progress, taskId, 'done')
    const ep = settings.endpoints.find((e) => e.id === 'purr:llamacpp')
    const res = await fetch(`${ep.baseUrl}/v1/models`, { headers: { authorization: `Bearer ${ep.apiKey}` } })
    const ids = (await res.json()).data.map((m) => m.id)
    assert.ok(ids.includes(settings.defaultModel), `defaultModel ${settings.defaultModel} is not among the served ids ${JSON.stringify(ids)}`)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('review 1 F7: evenimentele runnerului unui motor nu esueaza taskul de start al altui motor', async () => {
  const { mgr, progress } = makeManager({ catalog: () => FX19_CATALOG })
  const other = mgr['newTask']('start-engine')
  other.engine = 'llamacpp'
  const same = mgr['newTask']('start-engine')
  same.engine = 'ollama'
  mgr['onRunnerEvent']({ kind: 'restart', engine: 'ollama', message: 'ollama exited; restarting it once' })
  await sleep(10)
  assert.equal(progress.events.some((e) => e.taskId === other.taskId), false, 'the llamacpp start task got an ollama event')
  assert.equal(progress.events.some((e) => e.taskId === same.taskId && e.phase === 'error'), false, 'a restart is not an error')
  mgr['onRunnerEvent']({ kind: 'crashed', engine: 'ollama', message: 'ollama exited again' })
  await sleep(10)
  assert.ok(progress.events.some((e) => e.taskId === same.taskId && e.phase === 'error'))
  assert.equal(progress.events.some((e) => e.taskId === other.taskId), false)
})

/* ================= row 20: motoarele strata / basalt / vllm ================= */

await check('row 20: command builders for strata/basalt/vllm carry the documented flags (§5)', () => {
  // strata launch: comanda literala din row, fara --port/--api-key (decizia 2026-12-15)
  const launch = strataLaunchCommand('/home/x/.local/bin/strata', { family: 'qwen', model: 'SQ-1' })
  assert.equal(launch.binary, '/home/x/.local/bin/strata')
  assert.deepEqual(launch.args, ['launch', '--family', 'qwen', '--model', 'SQ-1', '--yes', '--no-tui'])
  // strata stop
  assert.deepEqual(strataStopCommand('/home/x/.local/bin/strata').args, ['launch', '--stop'])
  // basalt serve: --api-key-file e DOAR de linie de comanda (docs/configuration/index.md:79)
  const basalt = basaltServeCommand('/e/basalt/bin/basalt', { configPath: '/r/basalt_config.json', keyFilePath: '/r/api-key' })
  assert.deepEqual(basalt.args, ['serve', '--config', '/r/basalt_config.json', '--api-key-file', '/r/api-key'])
  // vllm serve: <repo> --host 127.0.0.1 --port <free> --api-key <key> (§0.6)
  const vllm = vllmServeCommand('/e/vllm/.venv/bin/vllm', { model: 'owner/name', port: 4321, apiKey: 'k' })
  assert.deepEqual(vllm.args, ['serve', 'owner/name', '--host', '127.0.0.1', '--port', '4321', '--api-key', 'k'])
})

await check('row 20: buildBasaltConfig emite config-ul v2 documentat, cu calea modelului relativa (§0.5)', () => {
  const config = buildBasaltConfig({ modelPath: '/models/fx.basalt', configDir: '/models', alias: 'fx', maxContext: 8192, port: 4321 })
  assert.equal(config.version, 2)
  assert.equal(config.models.length, 1)
  const m = config.models[0]
  assert.equal(m.model, 'fx.basalt') // relativ la configDir (docs/configuration/models.md:20)
  assert.equal(m.alias, 'fx')
  assert.equal(m.gpu, 0)
  // row 70: default-ul kv e fp16, default-ul documentat al lui Basalt
  // (docs/configuration/index.md:142); int8 e recomandat doar pentru
  // Qwen4-35B-A3B, iar Gemma 4 il refuza ("A model refuses another model's
  // values"). Managerul transmite kv-ul tensionat per model (tuneBasalt).
  assert.equal(m.kv, 'fp16')
  assert.equal(m['max-context'], 8192)
  assert.equal(config.server.host, '127.0.0.1')
  assert.equal(config.server.port, 4321)
  // health-loading 503: /health raspunde 503 cat timp incarca, 200 {loaded:true} cand e gata
  assert.equal(config.server['health-loading'], 503)
  // o cale a modelului pe alt disc (Windows) ramane absoluta (nu e relativa valida)
  const cross = buildBasaltConfig({ modelPath: 'D:\\models\\fx.basalt', configDir: 'C:\\run', alias: 'fx', maxContext: 1024, port: 1 })
  assert.equal(cross.models[0].model, 'D:\\models\\fx.basalt')
})

await check('row 20: pickUvAsset alege build-ul standalone uv dupa platforma/arch si cere digest (§0.8)', () => {
  const linux = hw({ platform: 'linux', arch: 'x64' })
  const assets = [
    { name: 'uv-x86_64-unknown-linux-gnu.tar.gz', digest: `sha256:${'a'.repeat(64)}` },
    { name: 'uv-aarch64-unknown-linux-gnu.tar.gz', digest: `sha256:${'b'.repeat(64)}` },
    { name: 'uv-x86_64-apple-darwin.tar.gz', digest: `sha256:${'c'.repeat(64)}` },
    { name: 'uv-x86_64-pc-windows-msvc.zip', digest: `sha256:${'d'.repeat(64)}` },
  ]
  assert.equal(pickUvAsset(assets, linux).assets[0].name, 'uv-x86_64-unknown-linux-gnu.tar.gz')
  // arm64 linux
  assert.equal(pickUvAsset(assets, hw({ platform: 'linux', arch: 'arm64' })).assets[0].name, 'uv-aarch64-unknown-linux-gnu.tar.gz')
  // musl e fallback cand lipseste gnu
  const muslOnly = [{ name: 'uv-x86_64-unknown-linux-musl.tar.gz', digest: `sha256:${'e'.repeat(64)}` }]
  assert.equal(pickUvAsset(muslOnly, linux).assets[0].name, 'uv-x86_64-unknown-linux-musl.tar.gz')
  // darwin / windows (maparea arm->aarch64 e deja acoperita de cazul linux de mai sus)
  assert.equal(pickUvAsset(assets, hw({ platform: 'darwin', arch: 'x64' })).assets[0].name, 'uv-x86_64-apple-darwin.tar.gz')
  assert.equal(pickUvAsset(assets, hw({ platform: 'win32', arch: 'x64' })).assets[0].name, 'uv-x86_64-pc-windows-msvc.zip')
  // un asset fara digest public e refuzat (decizia 4)
  assert.throws(() => pickUvAsset([{ name: 'uv-x86_64-unknown-linux-gnu.tar.gz' }], linux), /no published SHA-256 digest/)
  // fara potrivire: niciodata un asset ghicit
  assert.throws(() => pickUvAsset([], linux), /No suitable uv build/)
})

await check('row 20: resolveUv/resolveStrataBinary/resolveVllmBinary gasesc binarele in locatii injectate, nu pe PATH-ul real', () => {
  const root = mkdtempSync(join(tempRoot, 'resolve-'))
  const emptyPath = mkdtempSync(join(root, 'emptypath-'))
  try {
    // uv pe PATH-ul injectat (un folder de test, nu PATH-ul real)
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const uvPath = join(binDir, 'uv')
    writeFileSync(uvPath, '#!/bin/sh\nexit 0\n')
    chmodSync(uvPath, 0o755)
    assert.equal(resolveUv({ enginesDir: join(root, 'engines'), pathEnv: binDir, platform: 'linux' }), uvPath)
    // uv dezarhivat in engines/uv/<tag>/ (PATH-ul injectat nu-l are)
    const enginesDir = join(root, 'engines2')
    const uv2 = join(enginesDir, 'uv', '0.5.0', 'uv')
    mkdirSync(join(enginesDir, 'uv', '0.5.0'), { recursive: true })
    writeFileSync(uv2, '#!/bin/sh\nexit 0\n')
    chmodSync(uv2, 0o755)
    assert.equal(resolveUv({ enginesDir, pathEnv: emptyPath, platform: 'linux' }), uv2)
    // nici pe PATH, nici dezarhivat: null (callerul il instaleaza)
    assert.equal(resolveUv({ enginesDir: join(root, 'empty'), pathEnv: emptyPath, platform: 'linux' }), null)
    // numele binarului uv pe platforme
    assert.equal(uvBinaryName('win32'), 'uv.exe')
    assert.equal(uvBinaryName('linux'), 'uv')
    // strata in homeDir/.local/bin (locatia documentata, row 17/20)
    const home = join(root, 'home')
    const strata = join(home, '.local', 'bin', 'strata')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    writeFileSync(strata, '#!/bin/sh\nexit 0\n')
    chmodSync(strata, 0o755)
    assert.equal(resolveStrataBinary({ platform: 'linux', homeDir: home, pathEnv: emptyPath }), strata)
    // strata pe PATH cand lipseste din locatia documentata
    const strataOnPath = join(binDir, 'strata')
    writeFileSync(strataOnPath, '#!/bin/sh\nexit 0\n')
    chmodSync(strataOnPath, 0o755)
    assert.equal(resolveStrataBinary({ platform: 'linux', homeDir: join(root, 'nohome'), pathEnv: binDir }), strataOnPath)
    // strata pe Windows: %LOCALAPPDATA%\Strata\terminal\current\bin\strata.exe (§0.4)
    const lad = join(root, 'lad')
    const winStrata = join(lad, 'Strata', 'terminal', 'current', 'bin', 'strata.exe')
    mkdirSync(join(lad, 'Strata', 'terminal', 'current', 'bin'), { recursive: true })
    writeFileSync(winStrata, 'x')
    assert.equal(resolveStrataBinary({ platform: 'win32', localAppData: lad, pathEnv: emptyPath }), winStrata)
    // binarul vllm e cel din venv-ul purr (nu unde cauta findPurrInstall)
    assert.equal(resolveVllmBinary(join(root, 'engines3'), 'linux'), join(root, 'engines3', 'vllm', '.venv', 'bin', 'vllm'))
    assert.equal(resolveVllmBinary(join(root, 'engines3'), 'win32'), join(root, 'engines3', 'vllm', '.venv', 'Scripts', 'vllm.exe'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await check('row 20: strata start lanseaza motorul, asteapta /v1/models si inregistreaza endpoint-ul fara key (§5)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-strata-'))
  // strata instalat de installer-ul per-user: in ~/.local/bin (locatia documentata)
  const home = mkdtempSync(join(tempRoot, 'mgr-strata-home-'))
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  writeFileSync(join(home, '.local', 'bin', 'strata'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(home, '.local', 'bin', 'strata'), 0o755)
  const emptyPath = mkdtempSync(join(tempRoot, 'mgr-strata-path-'))
  const port = await freePort()
  const { mgr, settings, progress } = makeManager({
    enginesDir,
    homeDir: home,
    pathEnv: emptyPath, // niciodata strata/uv din PATH-ul real (row)
    strataPort: port,
    probePort: async () => null, // niciun server in ascultare
    catalog: () => [catEntry({ id: 'f-strata-x', engine: 'strata', label: 'Strata X', source: { kind: 'strata', family: 'fx', model: 'SQ-1' } })],
    buildCommand: (engine, ctx) => {
      if (engine === 'strata' && ctx.stop) return { binary: process.execPath, args: ['-e', ''] }
      return { binary: process.execPath, args: [FAKE_STRATA, '--port', String(ctx.port), '--family', ctx.family, '--model', ctx.model] }
    },
  })
  try {
    const { taskId } = mgr.start('strata', 'f-strata-x')
    await waitForPhase(progress, taskId, 'done')
    const ep = settings.endpoints.find((e) => e.id === 'purr:strata')
    assert.ok(ep, 'no purr:strata endpoint registered')
    assert.equal(ep.kind, 'openai')
    assert.equal(ep.baseUrl, `http://127.0.0.1:${port}`)
    // row 20: conexiune fara key (default-ul safe 2026-12-15)
    assert.equal(ep.apiKey, undefined)
    // selectia modelului: id-ul din /v1/models al serverului
    assert.equal(settings.defaultModel, 'fx/SQ-1')
    // serverul raspunde in forma OpenAI, fara key
    const models = await portAnswers(`http://127.0.0.1:${port}/v1/models`)
    assert.ok(models && models.status === 200)
    // stop: purr l-a pornit => true, serverul se opreste
    assert.equal(await mgr.stop('strata'), true)
    assert.equal(await portAnswers(`http://127.0.0.1:${port}/v1/models`, 400), null)
    // a doua oprire: nimic pornit => false
    assert.equal(await mgr.stop('strata'), false)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
    rmSync(emptyPath, { recursive: true, force: true })
  }
})

await check('row 20: download-ul unui model strata = start: serverul e pregatit si inregistrat (§5)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-strata-dl-'))
  const home = mkdtempSync(join(tempRoot, 'mgr-strata-dl-home-'))
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  writeFileSync(join(home, '.local', 'bin', 'strata'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(home, '.local', 'bin', 'strata'), 0o755)
  const emptyPath = mkdtempSync(join(tempRoot, 'mgr-strata-dl-path-'))
  const port = await freePort()
  const { mgr, settings, progress } = makeManager({
    enginesDir,
    homeDir: home,
    pathEnv: emptyPath,
    strataPort: port,
    probePort: async () => null,
    catalog: () => [catEntry({ id: 'f-strata-x', engine: 'strata', label: 'Strata X', source: { kind: 'strata', family: 'fx', model: 'SQ-1' } })],
    buildCommand: (engine, ctx) =>
      engine === 'strata' && !ctx.stop
        ? { binary: process.execPath, args: [FAKE_STRATA, '--port', String(ctx.port), '--family', ctx.family, '--model', ctx.model] }
        : { binary: process.execPath, args: ['-e', ''] },
  })
  try {
    const { taskId } = mgr.download({ modelId: 'f-strata-x' })
    await waitForPhase(progress, taskId, 'done')
    // serverul e pornit si inregistrat (aceeasi cale ca start)
    const ep = settings.endpoints.find((e) => e.id === 'purr:strata')
    assert.ok(ep, 'no purr:strata endpoint after download')
    assert.equal(ep.baseUrl, `http://127.0.0.1:${port}`)
    assert.equal(settings.defaultModel, 'fx/SQ-1')
    assert.ok(await portAnswers(`http://127.0.0.1:${port}/v1/models`))
    assert.equal(await mgr.stop('strata'), true)
    // oprit si ramas oprit: --stop nu porneste un al doilea server pe port
    await sleep(300)
    assert.equal(await portAnswers(`http://127.0.0.1:${port}/v1/models`, 400), null)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
    rmSync(emptyPath, { recursive: true, force: true })
  }
})

await check('row 20: un Strata existent pe port e folosit ca atare si NICIODATA oprit; stop => false (R04)', async () => {
  // un server Strata (OpenAI) pe care purr nu l-a pornit; de la row 34 (C2)
  // isi dovedeste identitatea prin /health inainte ca purr sa il foloseasca
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'foreign-model', object: 'model' }] }))
      return
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(strataHealthBody(true)))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const port = srv.port
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-strata-r04-'))
  const stopMarker = join(tempRoot, `strata-stop-marker-${port}`)
  const { mgr, settings, progress } = makeManager({
    enginesDir,
    strataPort: port,
    probePort: async (base) => (base === `http://127.0.0.1:${port}` ? 'openai' : null),
    buildCommand: (engine, ctx) => {
      if (engine === 'strata' && ctx.stop) {
        return { binary: process.execPath, args: ['-e', `require("fs").writeFileSync(${JSON.stringify(stopMarker)}, "stop")`] }
      }
      return { binary: process.execPath, args: [FAKE_STRATA, '--port', String(ctx.port)] }
    },
  })
  try {
    const { taskId } = mgr.start('strata')
    const done = await waitForPhase(progress, taskId, 'done')
    assert.ok(/already running/.test(done.message ?? ''), done.message)
    const ep = settings.endpoints.find((e) => e.id === 'purr:strata')
    assert.ok(ep && ep.baseUrl === `http://127.0.0.1:${port}`)
    // purr nu l-a pornit: stop nu are voie sa il opreasca
    assert.equal(await mgr.stop('strata'), false)
    // serverul strain traieste mai departe + niciun `strata launch --stop` nu a fost rulat
    assert.ok(await portAnswers(`http://127.0.0.1:${port}/v1/models`))
    await sleep(150)
    assert.equal(existsSync(stopMarker), false, 'a oprit un Strata pe care purr nu l-a pornit')
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(stopMarker, { force: true })
    await srv.close()
  }
})

await check('row 34 (C2): un server OpenAI fara semnal pe port NU e folosit ca Strata; refuz clar, serverul strain netorops', async () => {
  // raspunde OpenAI pe /v1/models, dar /health nu are niciodata "service": "strata"
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'foreign-model', object: 'model' }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const port = srv.port
  const stopMarker = join(tempRoot, `strata-stop-marker-nosignal-${port}`)
  const { mgr, settings, progress } = makeManager({
    strataPort: port,
    probePort: async (base) => (base === `http://127.0.0.1:${port}` ? 'openai' : null),
    buildCommand: (engine, ctx) => {
      if (engine === 'strata' && ctx.stop) {
        return { binary: process.execPath, args: ['-e', `require("fs").writeFileSync(${JSON.stringify(stopMarker)}, "stop")`] }
      }
      return { binary: process.execPath, args: [FAKE_STRATA, '--port', String(ctx.port)] }
    },
  })
  try {
    const { taskId } = mgr.start('strata')
    const err = await waitForPhase(progress, taskId, 'error')
    assert.ok(/does not prove it is Strata/.test(err.message ?? ''), err.message)
    // serverul generic nu a fost etichetat "purr Strata"
    assert.equal(settings.endpoints.find((e) => e.id === 'purr:strata'), undefined)
    // R04 ramane valabil pentru ce este: serverul strain traieste mai departe,
    // purr nu il opreste si nu a rulat niciun `strata launch --stop`
    assert.equal(await mgr.stop('strata'), false)
    assert.ok(await portAnswers(`http://127.0.0.1:${port}/v1/models`))
    await sleep(150)
    assert.equal(existsSync(stopMarker), false, 'a oprit un server pe care purr nu l-a pornit')
  } finally {
    mgr.stopEnginesNow()
    rmSync(stopMarker, { force: true })
    await srv.close()
  }
})

await check('row 20: stop pe un Strata pornit de purr ruleaza `strata launch --stop` si il opreste', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-strata-stop-'))
  const home = mkdtempSync(join(tempRoot, 'mgr-strata-stop-home-'))
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  writeFileSync(join(home, '.local', 'bin', 'strata'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(home, '.local', 'bin', 'strata'), 0o755)
  const emptyPath = mkdtempSync(join(tempRoot, 'mgr-strata-stop-path-'))
  const port = await freePort()
  const stopMarker = join(tempRoot, 'strata-stop-launched-marker')
  const { mgr, progress } = makeManager({
    enginesDir,
    homeDir: home,
    pathEnv: emptyPath,
    strataPort: port,
    probePort: async () => null,
    catalog: () => [catEntry({ id: 'f-strata-x', engine: 'strata', label: 'Strata X', source: { kind: 'strata', family: 'fx', model: 'SQ-1' } })],
    buildCommand: (engine, ctx) => {
      if (engine === 'strata' && ctx.stop) {
        return { binary: process.execPath, args: ['-e', `require("fs").writeFileSync(${JSON.stringify(stopMarker)}, "stop")`] }
      }
      return { binary: process.execPath, args: [FAKE_STRATA, '--port', String(ctx.port), '--family', ctx.family, '--model', ctx.model] }
    },
  })
  try {
    const { taskId } = mgr.start('strata', 'f-strata-x')
    await waitForPhase(progress, taskId, 'done')
    assert.equal(await mgr.stop('strata'), true)
    // serverul pornit de purr e oprit
    assert.equal(await portAnswers(`http://127.0.0.1:${port}/v1/models`, 400), null)
    // `strata launch --stop` a fost rulat (doar pentru un Strata pornit de purr)
    await sleep(150)
    assert.equal(existsSync(stopMarker), true, 'strata launch --stop was not run for a purr-launched Strata')
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
    rmSync(emptyPath, { recursive: true, force: true })
    rmSync(stopMarker, { force: true })
  }
})

await check('review row 20: `strata launch --stop` e asteptat; unul care nu iese e omorat, nu lasat orfan', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-strata-hang-'))
  const home = mkdtempSync(join(tempRoot, 'mgr-strata-hang-home-'))
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  writeFileSync(join(home, '.local', 'bin', 'strata'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(home, '.local', 'bin', 'strata'), 0o755)
  const emptyPath = mkdtempSync(join(tempRoot, 'mgr-strata-hang-path-'))
  const port = await freePort()
  const pidFile = join(tempRoot, `strata-stop-hang-pid-${port}`)
  const { mgr, progress } = makeManager({
    enginesDir,
    homeDir: home,
    pathEnv: emptyPath,
    strataPort: port,
    strataStopTimeoutMs: 500,
    probePort: async () => null,
    catalog: () => [catEntry({ id: 'f-strata-x', engine: 'strata', label: 'Strata X', source: { kind: 'strata', family: 'fx', model: 'SQ-1' } })],
    buildCommand: (engine, ctx) => {
      if (engine === 'strata' && ctx.stop) {
        // un --stop care nu mai iese: scrie pid-ul si ramane in viata
        return { binary: process.execPath, args: ['-e', `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`] }
      }
      return { binary: process.execPath, args: [FAKE_STRATA, '--port', String(ctx.port), '--family', ctx.family, '--model', ctx.model] }
    },
  })
  let stopPid = 0
  try {
    const { taskId } = mgr.start('strata', 'f-strata-x')
    await waitForPhase(progress, taskId, 'done')
    assert.equal(await mgr.stop('strata'), true)
    // stop() s-a intors: comanda --stop a fost asteptata, deci a scris pid-ul
    assert.ok(existsSync(pidFile), 'stop() returned before `strata launch --stop` ran')
    stopPid = Number(readFileSync(pidFile, 'utf8'))
    await sleep(100)
    let alive = true
    try { process.kill(stopPid, 0) } catch { alive = false }
    assert.equal(alive, false, `the hung \`strata launch --stop\` (pid ${stopPid}) outlived stop()`)
  } finally {
    if (stopPid) { try { process.kill(stopPid, 'SIGKILL') } catch { /* deja oprit */ } }
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
    rmSync(emptyPath, { recursive: true, force: true })
    rmSync(pidFile, { force: true })
  }
})

await check('row 20: basalt start scrie config+key 0600, asteapta /health loaded si inregistreaza endpoint-ul (§0.5, §5)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-basalt-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'mgr-basalt-models-'))
  // basalt instalat de purr: engines/basalt/<tag>/bin/basalt (layout-ul din binaryNames)
  mkdirSync(join(enginesDir, 'basalt', 'b1', 'bin'), { recursive: true })
  writeFileSync(join(enginesDir, 'basalt', 'b1', 'bin', 'basalt'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(enginesDir, 'basalt', 'b1', 'bin', 'basalt'), 0o755)
  writeFileSync(join(modelsDir, 'fx.basalt'), 'fixture pack')
  const key = 'basalt-test-key-0123456789abcdef'
  const { mgr, settings, progress } = makeManager({
    enginesDir,
    modelsDir: () => modelsDir,
    // Blackwell: Basalt e suportat (garda de suport din start() trece)
    hardware: async () => HW_BLACKWELL,
    apiKey: () => key,
    catalog: () => [catEntry({ id: 'f-basalt-x', engine: 'basalt', label: 'Basalt X', context: 4096, source: { kind: 'hf', repo: 'fx/b', file: 'fx.basalt', sha256: 'c'.repeat(64) } })],
    buildCommand: (engine, ctx) =>
      engine === 'basalt'
        ? {
            binary: process.execPath,
            args: [FAKE_BASALT, '--port', String(ctx.port), '--config', ctx.configPath ?? '', '--api-key-file', ctx.keyFilePath ?? ''],
            // review row 20: 503 cat incarca, apoi 200 {loaded:false}, abia apoi {loaded:true}
            env: { HEALTH_503_TIMES: '2', HEALTH_200_LOADING_TIMES: '3' },
          }
        : { binary: process.execPath, args: ['-e', ''] },
  })
  try {
    const { taskId } = mgr.start('basalt', 'f-basalt-x')
    await waitForPhase(progress, taskId, 'done')
    // config-ul generat + fisierul de cheie 0600 in folderul de runtime
    const runDir = join(enginesDir, 'run', 'basalt')
    const configPath = join(runDir, 'basalt_config.json')
    const keyFilePath = join(runDir, 'api-key')
    assert.ok(existsSync(configPath), 'basalt_config.json not written')
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    assert.equal(config.version, 2)
    assert.equal(config.models[0].alias, 'fx')
    assert.equal(config.models[0]['max-context'], 4096)
    assert.equal(config.server['health-loading'], 503)
    assert.ok(existsSync(keyFilePath), 'key file not written')
    // §5: fisierul de cheie e 0600, prima linie = cheia
    assert.equal(statSync(keyFilePath).mode & 0o777, 0o600, `key file mode ${ (statSync(keyFilePath).mode & 0o777).toString(8)}`)
    assert.equal(readFileSync(keyFilePath, 'utf8').split('\n')[0], key)
    // endpoint manual cu cheia + modelul selectat = aliasul
    const ep = settings.endpoints.find((e) => e.id === 'purr:basalt')
    assert.ok(ep, 'no purr:basalt endpoint')
    assert.equal(ep.kind, 'openai')
    assert.equal(ep.apiKey, key)
    assert.equal(settings.defaultModel, 'fx')
    // serverul raspunde /health 200 {loaded:true}
    const health = await portAnswers(`${ep.baseUrl}/health`)
    assert.ok(health && health.status === 200)
    // readiness-ul a asteptat `loaded: true`: 2x503 + 3x200 {loaded:false} + cel bun
    // inainte de 'done' (verificarea de mai sus e a 7-a)
    const hits = await (await fetch(`${ep.baseUrl}/debug/health-hits`)).json()
    assert.ok(hits.hits >= 7, `start was done after ${hits.hits - 1} /health polls; a 200 {loaded:false} is not ready`)
    assert.equal(await mgr.stop('basalt'), true)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('row 20: vllm start serveste repo-ul dat de utilizator, e gata pe /v1/models si inregistreaza endpoint-ul (§0.6)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-vllm-'))
  const port = await freePort()
  const { mgr, settings, progress } = makeManager({
    enginesDir,
    // Blackwell + NVIDIA: vLLM e suportat (garda de suport din start() trece)
    hardware: async () => HW_BLACKWELL,
    // binarul vllm e cel din venv; injectionam pe FAKE_VLLM ca sa existe
    vllmBinary: FAKE_VLLM,
    apiKey: () => 'vllm-test-key-0123456789abcdef',
    findPort: async () => port,
    buildCommand: (engine, ctx) =>
      engine === 'vllm'
        ? { binary: process.execPath, args: [FAKE_VLLM, '--port', String(ctx.port), '--model', ctx.model ?? ''] }
        : { binary: process.execPath, args: ['-e', ''] },
  })
  try {
    const { taskId } = mgr.start('vllm', 'fx/model')
    await waitForPhase(progress, taskId, 'done')
    const ep = settings.endpoints.find((e) => e.id === 'purr:vllm')
    assert.ok(ep, 'no purr:vllm endpoint')
    assert.equal(ep.kind, 'openai')
    assert.equal(ep.baseUrl, `http://127.0.0.1:${port}`)
    assert.equal(ep.apiKey, 'vllm-test-key-0123456789abcdef')
    // modelul selectat = id-ul reportat de /v1/models (repo-ul dat de utilizator)
    assert.equal(settings.defaultModel, 'fx/model')
    assert.ok(await portAnswers(`http://127.0.0.1:${port}/v1/models`))
    assert.equal(await mgr.stop('vllm'), true)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 20: vllm cere un id de repository Hugging Face valid (owner/name), niciodata recomandat (§0.6)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'mgr-vllm2-'))
  const { mgr, progress } = makeManager({
    enginesDir,
    hardware: async () => HW_BLACKWELL,
    vllmBinary: FAKE_VLLM,
  })
  try {
    // fara model: cere un repo id
    const { taskId: t1 } = mgr.start('vllm')
    const e1 = await waitForPhase(progress, t1, 'error')
    assert.ok(/Hugging Face repository id/.test(e1.message ?? ''), e1.message)
    // un id rau-format (nu owner/name) e refuzat
    const { taskId: t2 } = mgr.start('vllm', 'nu-un-repo')
    const e2 = await waitForPhase(progress, t2, 'error')
    assert.ok(/expected owner\/name/.test(e2.message ?? ''), e2.message)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

/* ---- row 20: installerele (fake release server + fake programmes, niciodata reale) ---- */

await check('row 20: installVllm creeaza venv-ul cu uv, instaleaza vllm si ruleaza download-kernels; idempotent (§0.6, §5)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'inst-vllm-'))
  const binDir = mkdtempSync(join(tempRoot, 'inst-vllm-bin-'))
  // fake uv (shell): logheaza argv; la `pip install vllm` creeza .venv/bin/vllm din sablon
  writeFileSync(join(binDir, 'uv'), [
    '#!/bin/sh',
    'if [ -n "$UV_LOG" ]; then echo "$*" >> "$UV_LOG"; fi',
    'case " $* " in',
    '  *" pip install vllm "*)',
    '    mkdir -p .venv/bin',
    '    cp "$UV_TEMPLATE" .venv/bin/vllm',
    '    chmod 755 .venv/bin/vllm',
    '    ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(join(binDir, 'uv'), 0o755)
  // sablonul fake vllm (shell): logheaza argv (installVllm il ruleaza cu download-kernels)
  writeFileSync(join(binDir, 'fake-vllm'), '#!/bin/sh\nif [ -n "$VLLM_LOG" ]; then echo "$*" >> "$VLLM_LOG"; fi\nexit 0\n')
  chmodSync(join(binDir, 'fake-vllm'), 0o755)
  const uvLog = join(tempRoot, `vllm-uv-log-${Date.now()}.txt`)
  const vllmLog = join(tempRoot, `vllm-vllm-log-${Date.now()}.txt`)
  const prev = { UV_LOG: process.env.UV_LOG, VLLM_LOG: process.env.VLLM_LOG, UV_TEMPLATE: process.env.UV_TEMPLATE }
  try {
    process.env.UV_LOG = uvLog
    process.env.VLLM_LOG = vllmLog
    process.env.UV_TEMPLATE = join(binDir, 'fake-vllm')
    const result = await installVllm({
      hardware: hw({ platform: 'linux', arch: 'x64' }),
      enginesDir,
      pathEnv: binDir, // uv gasit aici, niciodata pe PATH-ul real
      onProgress: () => undefined,
      signal: new AbortController().signal,
    })
    assert.equal(result.version, 'venv')
    assert.equal(result.binary, join(enginesDir, 'vllm', '.venv', 'bin', 'vllm'))
    assert.ok(existsSync(result.binary))
    // comenzile uv documentate (§5)
    const uvCalls = readFileSync(uvLog, 'utf8').trim().split('\n')
    assert.ok(uvCalls.includes('venv --python 3.12 --seed --managed-python'), JSON.stringify(uvCalls))
    assert.ok(uvCalls.includes('pip install vllm --torch-backend=auto'), JSON.stringify(uvCalls))
    // vllm download-kernels a rulat
    assert.equal(readFileSync(vllmLog, 'utf8').trim(), 'download-kernels')
  } finally {
    for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k] }
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(binDir, { recursive: true, force: true })
    rmSync(uvLog, { force: true })
    rmSync(vllmLog, { force: true })
  }
  // idempotent: binarul din venv exista => uv nu mai e apelat
  const enginesDir2 = mkdtempSync(join(tempRoot, 'inst-vllm2-'))
  const venvBin = join(enginesDir2, 'vllm', '.venv', 'bin')
  mkdirSync(venvBin, { recursive: true })
  writeFileSync(join(venvBin, 'vllm'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(venvBin, 'vllm'), 0o755)
  const uvLog2 = join(tempRoot, `vllm-uv-log2-${Date.now()}.txt`)
  const prev2 = process.env.UV_LOG
  try {
    process.env.UV_LOG = uvLog2
    const r2 = await installVllm({ hardware: hw({ platform: 'linux', arch: 'x64' }), enginesDir: enginesDir2, onProgress: () => undefined, signal: new AbortController().signal })
    assert.equal(r2.version, 'venv')
    assert.equal(r2.binary, join(venvBin, 'vllm'))
    assert.ok(!existsSync(uvLog2), 'uv should not have been called when vllm is already installed')
  } finally {
    if (prev2 === undefined) delete process.env.UV_LOG; else process.env.UV_LOG = prev2
    rmSync(enginesDir2, { recursive: true, force: true })
    rmSync(uvLog2, { force: true })
  }
})

await check('row 20: installStrata ruleaza install.sh per-user (digest) si pune strata in ~/.local/bin (§0.4, §5)', async () => {
  clearReleaseCache()
  const installSh = [
    '#!/bin/sh',
    'set -e',
    'mkdir -p "$HOME/.local/bin"',
    `echo '#!/bin/sh' > "$HOME/.local/bin/strata"`,
    `echo 'echo fake strata' >> "$HOME/.local/bin/strata"`,
    'chmod 755 "$HOME/.local/bin/strata"',
    'echo installed > "$HOME/installed-marker"',
    'echo "fake strata installer done"',
    '',
  ].join('\n')
  const installBytes = Buffer.from(installSh, 'utf8')
  const digest = `sha256:${sha256Hex(installBytes)}`
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/repos/Niko1221/Strata/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'install.sh', digest, size: installBytes.length, browser_download_url: 'https://github.com/Niko1221/Strata/releases/download/v1.0.0/install.sh' },
      ], 'v1.0.0'))
      return
    }
    if (req.url === '/Niko1221/Strata/releases/download/v1.0.0/install.sh') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(installBytes.length) })
      res.end(installBytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'inst-strata-'))
  const home = mkdtempSync(join(tempRoot, 'inst-strata-home-'))
  const emptyPath = mkdtempSync(join(tempRoot, 'inst-strata-path-'))
  try {
    const result = await withTestOrigin(srv.port, () =>
      installStrata({
        hardware: hw(),
        enginesDir,
        homeDir: home,
        pathEnv: emptyPath,
        testOrigin: `http://127.0.0.1:${srv.port}`,
        onProgress: () => undefined,
        signal: new AbortController().signal,
      }),
    )
    // strata ajunge in locatia per-user documentata; installer-ul a rulat cu HOME=homeDir
    assert.equal(result.binary, join(home, '.local', 'bin', 'strata'))
    assert.ok(isExecutableFile(result.binary, 'linux'))
    assert.ok(existsSync(join(home, 'installed-marker')), 'install.sh was not run with HOME=homeDir')
  } finally {
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
    rmSync(emptyPath, { recursive: true, force: true })
  }
})

await check('row 20: un installer Strata care esueaza opreste instalarea cu exit-ul sau (§5)', async () => {
  clearReleaseCache()
  const installBytes = Buffer.from('#!/bin/sh\nset -e\necho "boom" >&2\nexit 1\n', 'utf8')
  const digest = `sha256:${sha256Hex(installBytes)}`
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/repos/Niko1221/Strata/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'install.sh', digest, size: installBytes.length, browser_download_url: 'https://github.com/Niko1221/Strata/releases/download/v1.0.0/install.sh' },
      ], 'v1.0.0'))
      return
    }
    if (req.url === '/Niko1221/Strata/releases/download/v1.0.0/install.sh') {
      res.writeHead(200, { 'content-length': String(installBytes.length) })
      res.end(installBytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'inst-strata-fail-'))
  const home = mkdtempSync(join(tempRoot, 'inst-strata-fail-home-'))
  const emptyPath = mkdtempSync(join(tempRoot, 'inst-strata-fail-path-'))
  try {
    let err = null
    try {
      await withTestOrigin(srv.port, () =>
        installStrata({ hardware: hw(), enginesDir, homeDir: home, pathEnv: emptyPath, testOrigin: `http://127.0.0.1:${srv.port}`, onProgress: () => undefined, signal: new AbortController().signal }),
      )
    } catch (e) { err = e }
    assert.ok(err, 'installStrata should have failed')
    assert.ok(/The Strata installer failed \(exit 1\)/.test(err.message), err.message)
  } finally {
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
    rmSync(emptyPath, { recursive: true, force: true })
  }
})

await check('row 20: installUv dezarhiveaza release-ul standalone uv (digest verificat) in engines/uv/<tag> (§0.8)', async () => {
  clearReleaseCache()
  const tar = buildTar([
    tarDir('uv-x86_64-unknown-linux-gnu/'),
    tarFileMode('uv-x86_64-unknown-linux-gnu/uv', '#!/bin/sh\nexit 0\n', 0o755),
  ])
  const gz = gzipSync(tar)
  const digest = `sha256:${sha256Hex(gz)}`
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/repos/astral-sh/uv/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'uv-x86_64-unknown-linux-gnu.tar.gz', digest, size: gz.length, browser_download_url: 'https://github.com/astral-sh/uv/releases/download/0.5.0/uv-x86_64-unknown-linux-gnu.tar.gz' },
      ], '0.5.0'))
      return
    }
    if (req.url === '/astral-sh/uv/releases/download/0.5.0/uv-x86_64-unknown-linux-gnu.tar.gz') {
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(gz.length) })
      res.end(gz)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'inst-uv-'))
  try {
    const result = await withTestOrigin(srv.port, () =>
      installUv({
        hardware: hw({ platform: 'linux', arch: 'x64' }),
        enginesDir,
        testOrigin: `http://127.0.0.1:${srv.port}`,
        onProgress: () => undefined,
        signal: new AbortController().signal,
      }),
    )
    assert.equal(result.version, '0.5.0')
    // arhiva cu un folder-top se flatten-eaza => binarul e in radacina versionii
    assert.equal(result.binary, join(enginesDir, 'uv', '0.5.0', 'uv'))
    assert.ok(existsSync(result.binary))
    assert.ok(isExecutableFile(result.binary, 'linux'))
  } finally {
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 20: un asset uv cu digest gresit e refuzat, nimic instalat (decizia 4)', async () => {
  clearReleaseCache()
  const tar = buildTar([
    tarDir('uv-x86_64-unknown-linux-gnu/'),
    tarFileMode('uv-x86_64-unknown-linux-gnu/uv', '#!/bin/sh\nexit 0\n', 0o755),
  ])
  const gz = gzipSync(tar)
  const wrongDigest = `sha256:${'0'.repeat(64)}`
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/repos/astral-sh/uv/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'uv-x86_64-unknown-linux-gnu.tar.gz', digest: wrongDigest, size: gz.length, browser_download_url: 'https://github.com/astral-sh/uv/releases/download/0.5.0/uv-x86_64-unknown-linux-gnu.tar.gz' },
      ], '0.5.0'))
      return
    }
    if (req.url === '/astral-sh/uv/releases/download/0.5.0/uv-x86_64-unknown-linux-gnu.tar.gz') {
      res.writeHead(200, { 'content-length': String(gz.length) })
      res.end(gz)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'inst-uv-digest-'))
  try {
    let err = null
    try {
      await withTestOrigin(srv.port, () =>
        installUv({ hardware: hw({ platform: 'linux', arch: 'x64' }), enginesDir, onProgress: () => undefined, testOrigin: `http://127.0.0.1:${srv.port}`, signal: new AbortController().signal }),
      )
    } catch (e) { err = e }
    assert.ok(err, 'installUv should have failed on digest mismatch')
    assert.equal(err.message, CHECKSUM_MISMATCH_MESSAGE)
    assert.ok(!existsSync(join(enginesDir, 'uv', '0.5.0', 'uv')), 'nothing should be installed on digest mismatch')
  } finally {
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
  }
})

await check('row 20: installBasalt extrage arhiva, ruleaza uv sync apoi bin/basalt doctor (§0.5, §5)', async () => {
  clearReleaseCache()
  const fakeBasalt = '#!/bin/sh\nif [ -n "$BASALT_LOG" ]; then echo "$*" >> "$BASALT_LOG"; fi\nexit 0\n'
  const tar = buildTar([
    tarDir('bin/'),
    tarFileMode('bin/basalt', fakeBasalt, 0o755),
  ])
  const gz = gzipSync(tar)
  const digest = `sha256:${sha256Hex(gz)}`
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/repos/jesdga95/basalt/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(fakeGithubRelease([
        { name: 'basalt-1.0.0-linux-x64.tar.gz', digest, size: gz.length, browser_download_url: 'https://github.com/jesdga95/basalt/releases/download/v1.0.0/basalt-1.0.0-linux-x64.tar.gz' },
      ], 'v1.0.0'))
      return
    }
    if (req.url === '/jesdga95/basalt/releases/download/v1.0.0/basalt-1.0.0-linux-x64.tar.gz') {
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(gz.length) })
      res.end(gz)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const enginesDir = mkdtempSync(join(tempRoot, 'inst-basalt-'))
  const binDir = mkdtempSync(join(tempRoot, 'inst-basalt-bin-'))
  // fake uv (shell): logheaza argv si iese cu 0 (uv sync trebuie doar sa reuseasca)
  writeFileSync(join(binDir, 'uv'), '#!/bin/sh\nif [ -n "$UV_LOG" ]; then echo "$*" >> "$UV_LOG"; fi\nexit 0\n')
  chmodSync(join(binDir, 'uv'), 0o755)
  const uvLog = join(tempRoot, `basalt-uv-log-${Date.now()}.txt`)
  const basaltLog = join(tempRoot, `basalt-log-${Date.now()}.txt`)
  const prev = { UV_LOG: process.env.UV_LOG, BASALT_LOG: process.env.BASALT_LOG }
  try {
    process.env.UV_LOG = uvLog
    process.env.BASALT_LOG = basaltLog
    const result = await withTestOrigin(srv.port, () =>
      installBasalt({
        hardware: hw({ platform: 'linux', arch: 'x64' }),
        enginesDir,
        pathEnv: binDir,
        testOrigin: `http://127.0.0.1:${srv.port}`,
        onProgress: () => undefined,
        signal: new AbortController().signal,
      }),
    )
    assert.equal(result.version, 'v1.0.0')
    assert.equal(result.binary, join(enginesDir, 'basalt', 'v1.0.0', 'bin', 'basalt'))
    assert.ok(existsSync(result.binary))
    assert.ok(isExecutableFile(result.binary, 'linux'))
    // uv sync + bin/basalt doctor au rulat (§5)
    assert.equal(readFileSync(uvLog, 'utf8').trim(), 'sync')
    assert.equal(readFileSync(basaltLog, 'utf8').trim(), 'doctor')
  } finally {
    for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k] }
    await srv.close()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(binDir, { recursive: true, force: true })
    rmSync(uvLog, { force: true })
    rmSync(basaltLog, { force: true })
  }
})

/* ---- row 21 (setup design §7): id-uri hf:<repo>/<fisier>, listarea
   modelelor, sidecar-ul custom-urilor si canalul de crash dupa task ---- */

const FAKE_CRASH_LLAMACPP = join(fakeEngineDir, 'fake-crash-llamacpp.mjs')
writeFileSync(FAKE_CRASH_LLAMACPP, [
  '// Fake llama-server pentru canalul de crash (row 21): prima viata serveste',
  '// /health; a doua viata (marker-ul exista) iese imediat, ca runner-ul sa',
  '// raporteze un crash dupa ce task-ul de start s-a incheiat.',
  "import { createServer } from 'node:http'",
  "import { existsSync, writeFileSync } from 'node:fs'",
  "const args = process.argv.slice(2)",
  "const get = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null }",
  "const port = Number(get('--port'))",
  "const marker = process.env.CRASH_MARKER || ''",
  "if (marker && existsSync(marker)) { console.log('crash fake: second life'); process.exit(1) }",
  "if (marker) writeFileSync(marker, '1')",
  "const server = createServer((req, res) => {",
  "  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); return }",
  "  res.writeHead(404); res.end()",
  "})",
  "server.listen(port, '127.0.0.1', () => console.log('crash fake listening'))",
].join('\n'))

function purrInstalledLlamacpp(dir) {
  mkdirSync(join(dir, 'llamacpp', 'b1'), { recursive: true })
  writeFileSync(join(dir, 'llamacpp', 'b1', 'llama-server'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(dir, 'llamacpp', 'b1', 'llama-server'), 0o755)
}

await check('row 21: start llama.cpp accepts hf:<repo>/<file> for a GGUF already in modelsDir (README item (c))', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'r21-ll-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'r21-ll-models-'))
  purrInstalledLlamacpp(enginesDir)
  writeFileSync(join(modelsDir, 'custom.gguf'), 'fixture')
  writeFileSync(join(modelsDir, 'm.gguf'), 'fixture')
  const seen = []
  const { mgr, settings, progress } = makeManager({
    enginesDir,
    modelsDir: () => modelsDir,
    catalog: () => FX19_CATALOG,
    buildCommand: (_engine, ctx) => {
      seen.push(ctx)
      return {
        binary: process.execPath,
        args: [FAKE_LLAMACPP, '--port', String(ctx.port), '--api-key', ctx.apiKey ?? '', '-m', ctx.modelPath ?? '', '-c', String(ctx.context ?? 0)],
        env: {},
      }
    },
  })
  try {
    // un GGUF custom: basename-ul nu e in catalog -> contextul e 0 (il decide
    // modelul, §0.3), alias-ul e basename-ul fara extensie
    const t1 = mgr.start('llamacpp', 'hf:me/repo/custom.gguf')
    await waitForPhase(progress, t1.taskId, 'done')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].context, 0, 'a custom GGUF without a catalog entry must start with context 0')
    assert.equal(seen[0].alias, 'custom')
    assert.equal(seen[0].modelPath, join(modelsDir, 'custom.gguf'))
    assert.equal(settings.defaultModel, 'custom')
    assert.equal(await mgr.stop('llamacpp'), true)
    // un id hf: cu basename-ul din catalog isi ia contextul din catalog
    const t2 = mgr.start('llamacpp', 'hf:other/x/m.gguf')
    await waitForPhase(progress, t2.taskId, 'done')
    assert.equal(seen.length, 2)
    assert.equal(seen[1].context, FX19_CATALOG[0].context, 'a catalog basename must keep its catalog context')
    assert.equal(seen[1].alias, 'm')
    assert.equal(await mgr.stop('llamacpp'), true)
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('row 21: hf: ids are refused when invalid or not downloaded; catalog ids keep working (G19)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'r21-ref-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'r21-ref-models-'))
  purrInstalledLlamacpp(enginesDir)
  const { mgr, progress } = makeManager({
    enginesDir,
    modelsDir: () => modelsDir,
    catalog: () => FX19_CATALOG,
    buildCommand: (_engine, ctx) => ({
      binary: process.execPath,
      args: [FAKE_LLAMACPP, '--port', String(ctx.port), '--api-key', ctx.apiKey ?? '', '-m', ctx.modelPath ?? ''],
      env: {},
    }),
  })
  try {
    const refusals = [
      ['hf:me/repo/missing.gguf', /not downloaded yet/],
      ['hf:bad', /Unknown model id/],
      ['hf:o/n/file.txt', /Unknown model id/],
      ['hf:o/n/../x.gguf', /Unknown model id/],
      ['hf:owner/name/sub/x.gguf', /Unknown model id|not downloaded yet/],
    ]
    for (const [modelId, pattern] of refusals) {
      const { taskId } = mgr.start('llamacpp', modelId)
      const err = await waitForPhase(progress, taskId, 'error')
      assert.ok(pattern.test(err.message ?? ''), `${modelId}: ${err.message}`)
    }
    // un id de catalog ramane acceptat (caile vechi nu se schimba)
    writeFileSync(join(modelsDir, 'm.gguf'), 'fixture')
    const ok = mgr.start('llamacpp', 'fx-gguf')
    assert.ok(ok.taskId)
    await waitForPhase(progress, ok.taskId, 'done')
    await mgr.stop('llamacpp')
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('row 21: listModels lists the catalog + custom GGUFs (sidecar repo, else hf:local)', async () => {
  const modelsDir = mkdtempSync(join(tempRoot, 'r21-list-'))
  writeFileSync(join(modelsDir, 'm.gguf'), 'x')
  writeFileSync(join(modelsDir, 'extra.gguf'), 'yy')
  writeFileSync(join(modelsDir, 'extra.gguf.purr.json'), JSON.stringify({ repo: 'me/extra' }))
  writeFileSync(join(modelsDir, 'orphan.gguf'), 'z')
  // un sidecar cu un repo invalid e ignorat: id-ul cade pe hf:local
  writeFileSync(join(modelsDir, 'bad.gguf'), 'w')
  writeFileSync(join(modelsDir, 'bad.gguf.purr.json'), JSON.stringify({ repo: 'not a repo' }))
  const srv = await startFakeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ models: [{ name: 'fx-model:latest' }] }))
  })
  const { mgr } = makeManager({
    modelsDir: () => modelsDir,
    catalog: () => FX19_CATALOG,
    ollamaBaseUrl: `http://127.0.0.1:${srv.port}`,
  })
  try {
    const list = await mgr.listModels()
    const byId = new Map(list.map((m) => [m.id, m]))
    // catalog: fisierul de catalog e downloadat; tag-ul Ollama e vazut pe /api/tags
    assert.equal(byId.get('fx-gguf')?.downloaded, true)
    assert.equal(byId.get('fx-gguf')?.custom, false)
    assert.equal(byId.get('fx-ollama')?.downloaded, true, 'the /api/tags of the running server marks the tag')
    // custom cu sidecar: id-ul poarta repo-ul, sizeBytes e al fisierului
    const extra = byId.get('hf:me/extra/extra.gguf')
    assert.ok(extra, `missing hf:me/extra/extra.gguf in ${JSON.stringify(list.map((m) => m.id))}`)
    assert.equal(extra.custom, true)
    assert.equal(extra.downloaded, true)
    assert.equal(extra.engine, 'llamacpp')
    assert.equal(extra.sizeBytes, 2)
    // custom fara sidecar (sau sidecar invalid): hf:local
    assert.ok(byId.get('hf:local/orphan.gguf'), 'orphan.gguf must be listed as hf:local/orphan.gguf')
    assert.ok(byId.get('hf:local/bad.gguf'), 'a sidecar with an invalid repo must fall back to hf:local')
    // review 1 (F3): the catalog GGUF is listed once, as its catalog entry,
    // never a second time as a custom hf:local/<file>
    assert.equal(byId.get('hf:local/m.gguf'), undefined, `catalog m.gguf listed twice: ${JSON.stringify(list.map((m) => m.id))}`)
    assert.equal(list.filter((m) => m.custom).length, 3, JSON.stringify(list.map((m) => m.id)))
  } finally {
    await srv.close()
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

const setupPlanMod = await import('../src/renderer/src/setupPlan.ts')

await check('row 21 review 1 (F1): the wizard plan starts Ollama before pulling its model; the other engines download first', () => {
  const { buildWizardPlan } = setupPlanMod
  const rec = (engine, id) => ({ engine, model: { id, label: id, sizeBytes: 1 }, fit: 'good', reason: 'r', spareMiB: 1 })
  const none = (id) => ({ id, installed: 'none', running: false, supported: true })
  const kinds = (plan) => plan.map((p) => p.kind).join(',')
  // Ollama: manager.pullTask refuses a pull without a running Ollama server
  assert.equal(kinds(buildWizardPlan(rec('ollama', 'o1'), none('ollama'), [])), 'install-engine,start-engine,download-model')
  assert.equal(kinds(buildWizardPlan(rec('ollama', 'o1'), { ...none('ollama'), installed: 'purr' }, [{ id: 'o1', engine: 'ollama', label: 'o1', sizeBytes: 1, downloaded: true, custom: false }])), 'start-engine')
  // llama.cpp: the GGUF must be on disk before llama-server can start
  assert.equal(kinds(buildWizardPlan(rec('llamacpp', 'g1'), none('llamacpp'), [])), 'install-engine,download-model,start-engine')
  assert.equal(kinds(buildWizardPlan(rec('llamacpp', 'g1'), null, [{ id: 'g1', engine: 'llamacpp', label: 'g1', sizeBytes: 1, downloaded: true, custom: false }])), 'install-engine,start-engine')
  const start = buildWizardPlan(rec('ollama', 'o1'), none('ollama'), []).find((p) => p.kind === 'start-engine')
  assert.equal(start.modelId, 'o1', 'the Ollama start step carries the model so registerEndpoint selects it')
})

await check('row 21 review 1 (F2): the manager offers Download for a missing catalog GGUF, Start/Delete once it is on disk', () => {
  const { modelActions } = setupPlanMod
  const m = (over) => ({ id: 'x', engine: 'llamacpp', label: 'x', sizeBytes: 1, downloaded: false, custom: false, ...over })
  assert.deepEqual(modelActions('llamacpp', m({})), ['download'])
  // row 82: Delete (the trash) only where purr put the model (removable);
  // a running model has no Use (it is the one in use)
  assert.deepEqual(modelActions('llamacpp', m({ downloaded: true, removable: true })), ['start', 'delete'])
  assert.deepEqual(modelActions('llamacpp', m({ downloaded: true, custom: true, removable: true })), ['start', 'delete'])
  assert.deepEqual(modelActions('llamacpp', m({ downloaded: true, custom: true })), ['start'])
  assert.deepEqual(modelActions('llamacpp', m({ downloaded: true, removable: true, running: true })), ['delete'])
  assert.deepEqual(modelActions('basalt', m({ engine: 'basalt' })), ['download'])
  assert.deepEqual(modelActions('basalt', m({ engine: 'basalt', downloaded: true, removable: true })), ['start', 'delete'])
  // Ollama: a tag purr pulled is removable (Ollama's own delete), one purr
  // did not pull is never deleted by purr
  assert.deepEqual(modelActions('ollama', m({ engine: 'ollama' })), ['download'])
  assert.deepEqual(modelActions('ollama', m({ engine: 'ollama', downloaded: true })), ['start'])
  assert.deepEqual(modelActions('ollama', m({ engine: 'ollama', downloaded: true, removable: true })), ['start', 'delete'])
})

await check('row 21: remove accepts hf:<repo>/<file> and deletes the file, the .part and the sidecar', async () => {
  const modelsDir = mkdtempSync(join(tempRoot, 'r21-rm-'))
  writeFileSync(join(modelsDir, 'custom.gguf'), 'x')
  writeFileSync(join(modelsDir, 'custom.gguf.part'), 'partial')
  writeFileSync(join(modelsDir, 'custom.gguf.purr.json'), JSON.stringify({ repo: 'me/repo' }))
  const { mgr } = makeManager({ modelsDir: () => modelsDir, catalog: () => FX19_CATALOG })
  try {
    assert.equal(await mgr.remove({ modelId: 'hf:me/repo/custom.gguf' }), true)
    assert.equal(existsSync(join(modelsDir, 'custom.gguf')), false)
    assert.equal(existsSync(join(modelsDir, 'custom.gguf.part')), false)
    assert.equal(existsSync(join(modelsDir, 'custom.gguf.purr.json')), false)
    // un fisier inexistent: false, nu o eroare; o forma hf: invalida: false;
    // un id care nu e nici hf: nici de catalog: throw (comportamentul existent)
    assert.equal(await mgr.remove({ modelId: 'hf:me/repo/gone.gguf' }), false)
    assert.equal(await mgr.remove({ modelId: 'hf:o/n/file.txt' }), false)
    await assert.rejects(mgr.remove({ modelId: 'hf:bad' }), /Unknown model id/)
  } finally {
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('row 21: un download HF custom scrie sidecar-ul cu repo-ul (listarea il cunoaste)', async () => {
  const bytes = Buffer.from('custom-gguf-bytes')
  const sha = sha256Hex(bytes)
  const srv = await startFakeServer((req, res) => {
    if (req.url === '/api/models/me/extra/tree/main') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([{ type: 'file', path: 'extra.gguf', size: bytes.length, lfs: { oid: sha, size: bytes.length } }]))
      return
    }
    if (req.url === '/me/extra/resolve/main/extra.gguf') {
      res.writeHead(200, { 'content-length': String(bytes.length) })
      res.end(bytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const modelsDir = mkdtempSync(join(tempRoot, 'r21-side-'))
  const { mgr, progress } = makeManager({
    modelsDir: () => modelsDir,
    catalog: () => [],
    testOrigin: `http://127.0.0.1:${srv.port}`,
  })
  try {
    const { taskId } = mgr.download({ custom: { kind: 'hf', repo: 'me/extra', file: 'extra.gguf', sha256: '' } })
    await waitForPhase(progress, taskId, 'done')
    assert.deepEqual(readFileSync(join(modelsDir, 'extra.gguf')), bytes)
    const side = JSON.parse(readFileSync(join(modelsDir, 'extra.gguf.purr.json'), 'utf8'))
    assert.equal(side.repo, 'me/extra')
    assert.equal(side.file, 'extra.gguf')
    const list = await mgr.listModels()
    assert.ok(list.some((m) => m.id === 'hf:me/extra/extra.gguf' && m.custom === true))
  } finally {
    mgr.stopEnginesNow()
    await srv.close()
    rmSync(modelsDir, { recursive: true, force: true })
  }
})

await check('row 21: un crash dupa ce task-ul de start s-a incheiat devine setup:progress error (row 19 F12)', async () => {
  const enginesDir = mkdtempSync(join(tempRoot, 'r21-crash-'))
  const modelsDir = mkdtempSync(join(tempRoot, 'r21-crash-models-'))
  purrInstalledLlamacpp(enginesDir)
  writeFileSync(join(modelsDir, 'm.gguf'), 'fixture')
  const marker = join(tempRoot, `r21-crash-marker-${Date.now()}`)
  const { mgr, progress } = makeManager({
    enginesDir,
    modelsDir: () => modelsDir,
    catalog: () => FX19_CATALOG,
    buildCommand: (_engine, ctx) => ({
      binary: process.execPath,
      args: [FAKE_CRASH_LLAMACPP, '--port', String(ctx.port), '-m', ctx.modelPath ?? ''],
      env: { CRASH_MARKER: marker },
    }),
  })
  try {
    const { taskId } = mgr.start('llamacpp', 'fx-gguf')
    await waitForPhase(progress, taskId, 'done')
    // copilul moare dupa task: runner-ul il reporneste o data (§6), a doua
    // viata a fake-ului iese -> crash; task-ul de start e deja incheiat, deci
    // evenimentul nu are un task al lui si devine progress sintetic
    const rec = mgr['runner'].get('llamacpp')
    assert.ok(rec, 'the engine is not registered')
    rec.child.kill('SIGKILL')
    const crash = await waitForPhase(progress, 'crash:llamacpp', 'error', 15000)
    assert.equal(crash.kind, 'start-engine')
    assert.ok(/did not come back after the restart|again/.test(crash.message ?? ''), crash.message)
    // task-ul de start original nu a mai primit niciun eveniment DUPA done
    const doneIdx = progress.events.findIndex((e) => e.taskId === taskId && e.phase === 'done')
    const afterDone = progress.events.slice(doneIdx + 1).filter((e) => e.taskId === taskId)
    assert.deepEqual(afterDone, [], 'the finished start task received another event after done')
  } finally {
    mgr.stopEnginesNow()
    rmSync(enginesDir, { recursive: true, force: true })
    rmSync(modelsDir, { recursive: true, force: true })
    rmSync(marker, { force: true })
  }
})

await check('review row 20: niciun proces pornit de teste (fake engines, --stop) nu ramane in viata', async () => {
  // Linux: /proc; un copil lasat in urma de o verificare ar supravietui
  // process.exit-ului de mai jos (acelasi grup, ne-urmarit) - exact orfanii
  // fake-strata din review-ul row 20. Cei gasiti sunt omorati, apoi esec.
  if (!existsSync('/proc/self/cmdline')) return
  await sleep(300)
  const leaked = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue
    let cmdline = ''
    try { cmdline = readFileSync(join('/proc', entry, 'cmdline'), 'utf8').split('\0').join(' ') } catch { continue }
    if (cmdline.includes(tempRoot)) leaked.push({ pid: Number(entry), cmdline: cmdline.trim() })
  }
  for (const p of leaked) { try { process.kill(p.pid, 'SIGKILL') } catch { /* deja iesit */ } }
  assert.deepEqual(leaked, [], 'processes started by the setup tests are still alive')
})

rmSync(tempRoot, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`)
if (failed > 0) {
  console.log('SETUP_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_SETUP_TESTS_PASSED')
// iesire explicita: un spawn esuat cu timeout lasa un timer care intarzie
// iesirea procesului (knowledge note node-spawn-timeout-enoent)
process.exit(0)