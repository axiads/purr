#!/usr/bin/env node
/**
 * Row 73 (speed-estimates): the unit tests for the estimator and its matching
 * rules (README row 73 item 6). Every expected figure is read back from the
 * SHIPPED table src/shared/benchmarks.json (never a fixture table), so a
 * number that exists only in this test cannot pass; the research's own rows
 * (benchmarks.json, collected 2026-12-16) are the source of every value
 * asserted here.
 *
 * Pattern of scripts/test-installer-recommend.mjs: the resolve hook for
 * extensionless relative .ts specifiers, dynamic imports, a check() helper.
 * Pure functions only: no network, no real engines, no ports
 * (11434/1234/8080/8091 are never touched), no ~/.config/purr.
 * Run: node scripts/test-speed-estimates.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'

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

const speedMod = await import('../src/main/domains/setup/internal/speedEstimate.ts')
const { estimateSpeed, gpuClassOf, appleChipClass, modelClassOf } = speedMod
const { recommend, tooLargeOptions } = await import('../src/main/domains/setup/internal/recommend.ts')
const { formatSpeedLine, measuredSpeedLine, speedSourceTip } = await import('../src/shared/speedText.ts')
const { loadCatalog } = await import('../src/main/domains/setup/internal/catalog.ts')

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

/* ================= fixtures ================= */

const CATALOG = loadCatalog()
const byId = (id) => {
  const m = CATALOG.find((x) => x.id === id)
  assert.ok(m, `catalog entry ${id} missing`)
  return m
}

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

const nvidia = (name, vramMiB, computeCap, driver = '620.85.02') =>
  hw({ gpus: [{ vendor: 'nvidia', name, vramMiB, computeCap, driver }] })

const HW_3060 = { ...nvidia('NVIDIA GeForce RTX 3060', 12288, '8.6'), totalRamMiB: 32768 }
const HW_3090 = { ...nvidia('NVIDIA GeForce RTX 3090', 24576, '8.6'), totalRamMiB: 65536 }
const HW_4090 = { ...nvidia('NVIDIA GeForce RTX 4090', 24576, '8.9'), totalRamMiB: 32768 }
const HW_4070TiS = nvidia('NVIDIA GeForce RTX 4070 Ti SUPER', 16384, '8.9')
const HW_4080 = nvidia('NVIDIA GeForce RTX 4080', 16384, '8.9') // no table row, no stated bandwidth
const HW_CPU16 = hw({})
const apple = (unifiedMiB, chip) => hw({
  platform: 'darwin', arch: 'arm64', cpuModel: chip, totalRamMiB: unifiedMiB, unifiedMiB,
  gpus: [{ vendor: 'apple', name: 'Apple Silicon', vramMiB: 0 }],
})

/* ================= the shipped table itself ================= */

const TABLE = JSON.parse(readFileSync(new URL('../src/shared/benchmarks.json', import.meta.url), 'utf8'))

await check('row 73 item 1: every table row carries sources, a date, an estimate mark and a sane range', () => {
  assert.ok(TABLE.length >= 100, `expected the full research table, got ${TABLE.length} rows`)
  for (const r of TABLE) {
    assert.ok(Array.isArray(r.sources) && r.sources.length > 0, `${r.gpuClass}/${r.model}: no source`)
    for (const s of r.sources) {
      assert.match(s, /^https:\/\//, `${r.gpuClass}/${r.model}: source is not a URL: ${s}`)
      // the public-tree scrub would flag a local path: the two owner-measured
      // rows whose only sources were local files are not in the shipped table
      assert.ok(!s.startsWith('/'), `${r.gpuClass}/${r.model}: local source path shipped`)
    }
    assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/, `${r.gpuClass}/${r.model}: no ISO date`)
    assert.equal(typeof r.estimated, 'boolean', `${r.gpuClass}/${r.model}: estimated flag missing`)
    assert.ok(r.decodeTokS.low > 0 && r.decodeTokS.high >= r.decodeTokS.low, `${r.gpuClass}/${r.model}: bad range`)
    assert.ok(typeof r.modelClass === 'string' && r.modelClass.length > 0, `${r.gpuClass}/${r.model}: no model class`)
  }
  // positive control for the range rule: a swapped range would be caught
  assert.throws(() => {
    const bad = [{ ...TABLE[0], decodeTokS: { low: 100, high: 1 } }]
    assert.ok(bad[0].decodeTokS.high >= bad[0].decodeTokS.low)
  })
})

await check('row 73 item 1: the two local-source Strata rows and the two-card vLLM row are not shipped', () => {
  // the research's RTX 5090 Strata Flash-Next rows cite only the owner's local
  // files; the shipped table must not carry a non-public source (and no
  // catalog model is Flash-Next, so nothing usable was lost)
  assert.ok(!TABLE.some((r) => r.model.includes('Flash-Next') && r.engine === 'Strata' && r.gpuClass === 'RTX 5090'))
  assert.ok(!TABLE.some((r) => r.gpuClass === 'RTX 3090 x2'), 'the row that says "not a single-GPU number" is not shipped')
  // positive control: the Strata rows that DO have public sources are shipped
  assert.ok(TABLE.some((r) => r.engine === 'Strata' && r.gpuClass === 'RTX 3060' && r.modelClass === 'qwen3.6-35b-a3b'))
})

/* ================= class parsing (the matching rules' inputs) ================= */

await check('row 73 item 2: gpuClassOf reads the card class, never guesses', () => {
  assert.equal(gpuClassOf('nvidia', 'NVIDIA GeForce RTX 3060'), 'RTX 3060')
  assert.equal(gpuClassOf('nvidia', 'NVIDIA RTX 5090'), 'RTX 5090')
  assert.equal(gpuClassOf('nvidia', 'NVIDIA GeForce RTX 5060 Ti'), 'RTX 5060 Ti')
  assert.equal(gpuClassOf('nvidia', 'NVIDIA GeForce RTX 4070 Ti SUPER'), 'RTX 4070 Ti SUPER')
  assert.equal(gpuClassOf('amd', 'AMD Radeon RX 7900 XTX'), 'RX 7900 XTX')
  assert.equal(gpuClassOf('amd', 'Radeon AI PRO R9700'), 'Radeon AI PRO R9700')
  // an unreadable name has no class: the estimator must show nothing, not guess
  assert.equal(gpuClassOf('amd', 'card0'), null)
  assert.equal(gpuClassOf('nvidia', 'NVIDIA T4'), null)
  assert.equal(gpuClassOf('intel', 'Intel UHD'), null)
})

await check('row 73 item 2: appleChipClass reads the chip from the brand string', () => {
  assert.equal(appleChipClass('Apple M4 Pro'), 'Apple M4 Pro')
  assert.equal(appleChipClass('Apple M2'), 'Apple M2')
  assert.equal(appleChipClass('Apple M1 Max'), 'Apple M1 Max')
  assert.equal(appleChipClass('Unknown CPU'), null)
})

await check('row 73 item 2: modelClassOf maps the catalog to the table classes and nothing else', () => {
  assert.equal(modelClassOf(byId('strata-qwen3.6-35b-a3b-ud-q4-k-xl')), 'qwen3.6-35b-a3b')
  assert.equal(modelClassOf(byId('basalt-qwen3.8-27b-quasar-nvfp4')), 'qwen3.8-27b-dense')
  assert.equal(modelClassOf(byId('basalt-qwen4-35b-a3b-nvfp4')), 'qwen4-35b-a3b')
  assert.equal(modelClassOf(byId('basalt-gemma-4-26b-a4b-it-nvfp4-f8')), 'gemma-4-26b-a4b')
  assert.equal(modelClassOf(byId('ollama-qwen3-8b')), 'qwen-7b-8b')
  assert.equal(modelClassOf(byId('ollama-qwen2.5-7b')), 'qwen-7b-8b')
  assert.equal(modelClassOf(byId('ollama-llama3.1-8b')), 'qwen-7b-8b') // the table class covers Llama 3.1 8B
  assert.equal(modelClassOf(byId('llamacpp-llama-3.1-8b-instruct-q4-km')), 'qwen-7b-8b')
  // no basis, no class: the smaller models and the packs the table never measured
  assert.equal(modelClassOf(byId('ollama-qwen3-4b')), null)
  assert.equal(modelClassOf(byId('ollama-llama3.2-1b')), null)
  assert.equal(modelClassOf(byId('ollama-gemma3-4b')), null)
  assert.equal(modelClassOf(byId('strata-inkling-2-mini-sq-15')), null)
  assert.equal(modelClassOf(byId('strata-hy4-flash-sq-64')), null)
  assert.equal(modelClassOf(byId('basalt-gemma-4-12b-it-f8')), null)
  assert.equal(modelClassOf(byId('basalt-gemma-4-31b-it-nvfp4-f8')), null)
})

/* ================= exact matches (same GPU) ================= */

await check('row 73 item 2: same GPU - RTX 3060 Strata Qwen3.6 is the measured 58-64 row', () => {
  const est = estimateSpeed(HW_3060, 'strata', byId('strata-qwen3.6-35b-a3b-ud-q4-k-xl'))
  assert.ok(est)
  assert.equal(est.low, 58)
  assert.equal(est.high, 64)
  assert.equal(est.basis, 'measured')
  assert.ok(est.source.includes('QWEN36.md'), est.source)
})

await check('row 73 item 2: same GPU - llama.cpp 8B on RTX 3060 is the 54-59 estimate, both sources named', () => {
  const est = estimateSpeed(HW_3060, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km'))
  assert.ok(est)
  assert.equal(est.low, 54)
  assert.equal(est.high, 59)
  assert.equal(est.basis, 'estimated')
  assert.ok(est.source.includes('discussions/15013'), est.source)
  assert.ok(est.source.includes('hardware-corner'), est.source)
  assert.ok(est.source.includes(' | '), 'several sources are joined')
})

await check('row 73 item 2: Ollama falls back to the llama.cpp rows with the fact in the note', () => {
  const est = estimateSpeed(HW_3060, 'ollama', byId('ollama-qwen3-8b'))
  assert.ok(est)
  assert.equal(est.low, 54)
  assert.equal(est.high, 59)
  assert.equal(est.basis, 'estimated')
  assert.ok(/llama\.cpp backend/.test(est.note ?? ''), est.note)
  // positive control: on an RTX 5080 the Ollama rows are direct, no fallback note
  const hw5080 = nvidia('NVIDIA GeForce RTX 5080', 16384, '12.0', '580.65.02')
  const qwen14 = { ...byId('ollama-qwen3-8b'), id: 'fx-qwen2.5-14b', label: 'Qwen2.5 14B', source: { kind: 'ollama', tag: 'qwen2.5:14b' } }
  const direct = estimateSpeed(hw5080, 'ollama', qwen14)
  assert.ok(direct)
  assert.equal(direct.low, 99)
  assert.equal(direct.high, 99)
  assert.equal(direct.basis, 'measured')
  assert.ok(!/llama\.cpp backend/.test(direct.note ?? ''), direct.note)
  assert.ok(direct.source.includes('techfuelhq'), direct.source)
})

await check('row 73 review: a measured llama.cpp row shown for Ollama is an estimate, not a measurement', () => {
  const llama = estimateSpeed(HW_4090, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km'))
  assert.ok(llama)
  assert.equal(llama.basis, 'measured') // positive control: the llama.cpp row itself is measured
  const viaOllama = estimateSpeed(HW_4090, 'ollama', byId('ollama-llama3.1-8b'))
  assert.ok(viaOllama)
  assert.equal(viaOllama.low, llama.low)
  assert.equal(viaOllama.high, llama.high)
  assert.equal(viaOllama.basis, 'estimated')
  assert.equal(viaOllama.date, '2026-12-16')
})

await check('row 73 review: the exact match needs the same VRAM size (RTX 3060 8 GB is not the 12 GB row)', () => {
  const hw3060x8 = nvidia('NVIDIA GeForce RTX 3060', 8192, '8.6')
  assert.equal(estimateSpeed(hw3060x8, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km')), null)
  assert.ok(estimateSpeed(HW_3060, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km')))
})

await check('row 73 review: MoE hybrids and engine packs are never bandwidth-scaled to another card', () => {
  // RTX 5070 12 GB has a stated bandwidth and shares the 3060's VRAM class,
  // but the Strata Qwen3.6 figure (experts in RAM) is not bandwidth bound
  const hw5070 = { ...nvidia('NVIDIA GeForce RTX 5070', 12288, '12.0', '580.65.02'), totalRamMiB: 32768 }
  assert.equal(estimateSpeed(hw5070, 'strata', byId('strata-qwen3.6-35b-a3b-ud-q4-k-xl')), null)
  // and Strata on the 3090 has no own row: nothing, never the llama.cpp 167-173
  assert.equal(estimateSpeed(HW_3090, 'strata', byId('strata-qwen3.6-35b-a3b-ud-q4-k-xl')), null)
  // positive control: the dense 8B class on the same 5070 is its own row
  assert.ok(estimateSpeed(hw5070, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km')))
})

await check('row 73 review: the catalog models purr recommends map to their table rows', () => {
  const hw5090 = { ...nvidia('NVIDIA GeForce RTX 5090', 32607, '12.0', '580.65.02'), totalRamMiB: 65536 }
  const hw5060ti = { ...nvidia('NVIDIA GeForce RTX 5060 Ti', 16311, '12.0', '580.65.02'), totalRamMiB: 32768 }
  const cases = [
    [HW_3060, 'strata', 'strata-qwen3.6-35b-a3b-ud-q4-k-xl', 'Strata', 'qwen3.6-35b-a3b', 'RTX 3060'],
    [hw5090, 'basalt', 'basalt-qwen4-35b-a3b-nvfp4', 'Basalt', 'qwen4-35b-a3b', 'RTX 5090'],
    [hw5090, 'basalt', 'basalt-qwen3.8-27b-quasar-nvfp4', 'Basalt', 'qwen3.8-27b-dense', 'RTX 5090'],
    [hw5090, 'basalt', 'basalt-gemma-4-26b-a4b-it-nvfp4-f8', 'Basalt', 'gemma-4-26b-a4b', 'RTX 5090'],
    [hw5060ti, 'basalt', 'basalt-gemma-4-26b-a4b-it-nvfp4-f8', 'Basalt', 'gemma-4-26b-a4b', 'RTX 5060 Ti'],
    [HW_3090, 'ollama', 'ollama-qwen3-8b', 'llama.cpp', 'qwen-7b-8b', 'RTX 3090'],
    [HW_3090, 'ollama', 'ollama-qwen2.5-7b', 'llama.cpp', 'qwen-7b-8b', 'RTX 3090'],
  ]
  for (const [machine, engine, id, eng, cls, gpu] of cases) {
    const est = estimateSpeed(machine, engine, byId(id))
    const row = TABLE.find((r) => r.engine === eng && r.modelClass === cls && r.gpuClass === gpu)
    assert.ok(row, `no table row ${eng}/${cls}/${gpu}`)
    assert.ok(est, `${id} on ${gpu}: no estimate`)
    assert.equal(est.low, row.decodeTokS.low, id)
    assert.equal(est.high, row.decodeTokS.high, id)
  }
  // packs the table never measured stay without a figure
  for (const id of ['basalt-gemma-4-12b-it-f8', 'basalt-gemma-4-31b-it-nvfp4-f8']) {
    assert.equal(estimateSpeed(hw5090, 'basalt', byId(id)), null, id)
  }
})

await check('row 73 item 2: same GPU - measured rows beat estimated ones on the same class (RTX 4090 8B)', () => {
  const est = estimateSpeed(HW_4090, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km'))
  assert.ok(est)
  // the table has an estimate 132-146 and the measured hardware-corner row
  // 119-131 for the same class; the measured row wins
  assert.equal(est.low, 119)
  assert.equal(est.high, 131)
  assert.equal(est.basis, 'measured')
})

await check('row 73 item 2: same GPU - Basalt on RTX 5090 (the only Basalt rows in the table)', () => {
  const blackwell = hw({
    totalRamMiB: 65536, glibc: '2.39',
    gpus: [{ vendor: 'nvidia', name: 'NVIDIA RTX 5090', vramMiB: 32768, computeCap: '12.0', driver: '580.65.02' }],
  })
  const q27 = estimateSpeed(blackwell, 'basalt', byId('basalt-qwen3.8-27b-quasar-nvfp4'))
  assert.ok(q27)
  assert.equal(q27.low, 90)
  assert.equal(q27.high, 262)
  assert.equal(q27.basis, 'measured')
  const gemma = estimateSpeed(blackwell, 'basalt', byId('basalt-gemma-4-26b-a4b-it-nvfp4-f8'))
  assert.ok(gemma)
  assert.equal(gemma.low, 380)
  assert.equal(gemma.high, 705)
})

await check('row 73 item 2: Apple silicon matches the chip class (M4 Pro 8B: 35-39)', () => {
  const est = estimateSpeed(apple(24576, 'Apple M4 Pro'), 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km'))
  assert.ok(est)
  assert.equal(est.low, 35)
  assert.equal(est.high, 39)
  assert.equal(est.basis, 'estimated')
  // an unreadable chip has no class: nothing is shown
  assert.equal(estimateSpeed(apple(24576, 'Unknown CPU'), 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km')), null)
})

await check('row 73 item 2: CPU-only machines use the CPU-only class (8B: 8-14)', () => {
  const est = estimateSpeed(HW_CPU16, 'ollama', byId('ollama-qwen3-8b'))
  assert.ok(est)
  assert.equal(est.low, 8)
  assert.equal(est.high, 14)
  assert.equal(est.basis, 'estimated')
  assert.ok(/llama\.cpp backend/.test(est.note ?? ''), est.note)
})

/* ================= the VRAM/bandwidth scaling fallback ================= */

await check('row 73 item 2: same VRAM class scaled by memory bandwidth (4070 Ti SUPER 16 GB from the 5080 row)', () => {
  // the research states 672 GB/s for the 4070 Ti SUPER (sibling-card note);
  // the 16 GB llama.cpp 8B row is the RTX 5080 (960 GB/s, 129-142)
  const est = estimateSpeed(HW_4070TiS, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km'))
  assert.ok(est)
  assert.equal(est.low, 90) // 129 * 672/960 = 90.3
  assert.equal(est.high, 99) // 142 * 672/960 = 99.4
  assert.equal(est.basis, 'estimated')
  assert.ok(/scaled from the RTX 5080/.test(est.note ?? ''), est.note)
  assert.ok(est.source.includes('discussions/15013'), est.source)
  // positive control: the same model on the RTX 5080 itself is the unscaled row
  const exact = estimateSpeed(nvidia('NVIDIA GeForce RTX 5080', 16384, '12.0', '580.65.02'), 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km'))
  assert.ok(exact)
  assert.equal(exact.low, 129)
  assert.equal(exact.high, 142)
})

await check('row 73 item 2: a card whose bandwidth is not stated gets nothing (else none)', () => {
  // RTX 4080 16 GB: same VRAM class exists, but neither the table nor the
  // research states its bandwidth, so no scaling basis
  assert.equal(estimateSpeed(HW_4080, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km')), null)
  // an unreadable GPU name (rocm-smi fallback) has no class either
  const unreadable = hw({ gpus: [{ vendor: 'amd', name: 'card0', vramMiB: 16384 }] })
  assert.equal(estimateSpeed(unreadable, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km')), null)
})

/* ================= no basis: nothing is shown ================= */

await check('row 73 items 2-3: no basis in the table -> null (the UI shows nothing)', () => {
  // Inkling packs: the table never measured them
  assert.equal(estimateSpeed(HW_3060, 'strata', byId('strata-inkling-2-mini-sq-15')), null)
  // Hy4-Flash is not the table's Qwen3.8-Flash-Next
  assert.equal(estimateSpeed(HW_3060, 'strata', byId('strata-hy4-flash-sq-64')), null)
  // a model size the table has no class for
  assert.equal(estimateSpeed(HW_3060, 'llamacpp', byId('ollama-gemma3-4b')), null)
  // Strata never borrows llama.cpp rows
  assert.equal(estimateSpeed(HW_4090, 'strata', byId('strata-inkling-2-mini-sq-20')), null)
  // vLLM is never recommended (plan section 3), so no figure either
  assert.equal(estimateSpeed(HW_4090, 'vllm', byId('llamacpp-llama-3.1-8b-instruct-q4-km')), null)
  // an Intel GPU is never probed with a size (hardware.ts probes NVIDIA and
  // AMD only), so such a machine honestly counts as CPU-only
  const intel = hw({ gpus: [{ vendor: 'intel', name: 'Intel Arc', vramMiB: 0 }] })
  assert.equal(estimateSpeed(intel, 'llamacpp', byId('ollama-qwen3-8b'))?.low, 8)
})

/* ================= the wizard's rows carry the figure ================= */

await check('row 73 item 3: recommend() attaches the speed to each recommendation', () => {
  const recs = recommend({ hardware: HW_3060, engines: [], catalog: CATALOG })
  assert.equal(recs[0].model.id, 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  assert.equal(recs[0].speed?.low, 58)
  assert.equal(recs[0].speed?.high, 64)
  assert.equal(recs[0].speed?.basis, 'measured')
  assert.equal(recs[1].model.id, 'ollama-qwen3-8b')
  assert.equal(recs[1].speed?.low, 54)
  assert.equal(recs[2].model.id, 'llamacpp-llama-3.1-8b-instruct-q4-km')
  assert.equal(recs[2].speed?.low, 54)
})

await check('row 73 item 3: a recommendation without a basis carries no speed field', () => {
  // 4090: Strata picks the Inkling SQ-20 (current rules), the table never
  // measured Inkling: the card shows no speed, not a borrowed figure
  const recs = recommend({ hardware: HW_4090, engines: [], catalog: CATALOG })
  assert.equal(recs[0].model.id, 'strata-inkling-2-mini-sq-20')
  assert.equal(recs[0].speed, undefined)
  // positive control: the same machine's llama.cpp row does carry one
  assert.ok(recs.some((r) => r.speed !== undefined))
})

await check('row 73 review: a Too large row carries no speed (the model does not fit this machine)', () => {
  const fx = [{
    id: 'fx-llama-8b', engine: 'llamacpp', label: 'Llama 3.1 8B Instruct Q4_K_M (GGUF)', sizeBytes: 4920739200,
    minVramMiB: 13000, minRamMiB: 6000, context: 8192,
    source: { kind: 'hf', repo: 'fx/b', file: 'fx.gguf', sha256: 'e'.repeat(64) },
    sourceUrl: 'https://example.invalid/tree/main', checkedAt: '2026-12-16',
  }]
  // positive control: the table does have the 8B figure for this card
  assert.ok(estimateSpeed(HW_3060, 'llamacpp', fx[0]))
  const tooLarge = tooLargeOptions({ hardware: HW_3060, catalog: fx })
  assert.equal(tooLarge.length, 1)
  assert.equal(tooLarge[0].model.id, 'fx-llama-8b')
  assert.equal(tooLarge[0].speed, undefined)
  assert.ok(!('speed' in tooLarge[0]))
})

/* ================= the plain words (row 73 item 3) ================= */

await check('row 73 item 3: the line is "about X-Y tok/s on your GPU (about N-M words per second)"', () => {
  const line = formatSpeedLine({ low: 58, high: 64 }, 'on your GPU')
  assert.equal(line, 'about 58-64 tok/s on your GPU (about 44-48 words per second)')
  // equal figures collapse to one number
  assert.equal(formatSpeedLine({ low: 99, high: 99 }, 'on your GPU'), 'about 99 tok/s on your GPU (about 74 words per second)')
  // figures below 10 keep one decimal
  assert.equal(formatSpeedLine({ low: 8, high: 14 }, 'on this machine'), 'about 8-14 tok/s on this machine (about 6-11 words per second)')
})

await check('row 73 item 3: the info tip names the source, the basis and the note', () => {
  const est = estimateSpeed(HW_3060, 'strata', byId('strata-qwen3.6-35b-a3b-ud-q4-k-xl'))
  const tip = speedSourceTip(est)
  assert.ok(tip.startsWith('Source: https://'), tip)
  assert.ok(tip.includes('This is a published measurement.'), tip)
  assert.ok(tip.includes('(read 2026-12-16)'), tip)
  const scaled = estimateSpeed(HW_4070TiS, 'llamacpp', byId('llamacpp-llama-3.1-8b-instruct-q4-km'))
  const tip2 = speedSourceTip(scaled)
  assert.ok(tip2.includes('This is an estimate derived from published measurements.'), tip2)
  assert.ok(tip2.includes('scaled from the RTX 5080'), tip2)
})

/* ================= the guide's plain-words tables (row 73 item 5) ================= */

await check('row 73 item 4: the measured warm-up speed (row 70) sits next to the estimate', () => {
  // with an estimate from the shipped table: both figures, the measured first
  const est = estimateSpeed(HW_3060, 'strata', byId('strata-qwen3.6-35b-a3b-ud-q4-k-xl'))
  assert.ok(est, 'positive control: the 3060 Strata row has a basis')
  assert.equal(measuredSpeedLine(61.4, est), `Measured on your PC: 61 tok/s (estimate: about ${est.low}-${est.high} tok/s)`)
  // without an estimate: only the measured figure, never an invented range
  assert.equal(measuredSpeedLine(7.25), 'Measured on your PC: 7.3 tok/s')
  // the Ready view renders it from the start task's warm-up note
  const src = readFileSync(new URL('../src/renderer/src/setupView.ts', import.meta.url), 'utf8')
  const ready = src.slice(src.indexOf('async function showReady'), src.indexOf('function showNotReady'))
  assert.match(ready, /measuredSpeedLine\(Number\(speed\), estimate\)/)
  assert.match(ready, /selectedRec\.engine === engineId \? selectedRec\.speed/)
  assert.doesNotMatch(src, /TODO\(row 70\)/, 'the row 70 marker is resolved')
})

await check('row 73 item 5: the guide tables carry the same figures as the shipped table', async () => {
  const { readFileSync } = await import('node:fs')
  const guideRoot = new URL('../docs/guide/', import.meta.url)
  const enginesMd = readFileSync(new URL('engines.md', guideRoot), 'utf8')
  const modelsMd = readFileSync(new URL('models.md', guideRoot), 'utf8')
  const gettingStartedMd = readFileSync(new URL('getting-started.md', guideRoot), 'utf8')
  const troubleshootingMd = readFileSync(new URL('troubleshooting.md', guideRoot), 'utf8')
  // every range the guides quote for a class must exist in the shipped table;
  // a figure invented for the guide fails this check
  const claims = [
    ['engines.md', enginesMd, 'RTX 3060 12 GB | 54-59 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RTX 3060', 54, 59, true],
    ['engines.md', enginesMd, 'RTX 3070 8 GB | 67-74 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RTX 3070', 67, 74, true],
    ['engines.md', enginesMd, 'RTX 3080 10 GB | 98-108 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RTX 3080', 98, 108, true],
    ['engines.md', enginesMd, 'RTX 3090 24 GB | 113-125 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RTX 3090', 113, 125, true],
    ['engines.md', enginesMd, 'RTX 4060 8 GB | 42-46 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RTX 4060', 42, 46, true],
    ['engines.md', enginesMd, 'RTX 4070 12 GB | 70-77 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RTX 4070', 70, 77, true],
    ['engines.md', enginesMd, 'RTX 4090 24 GB | 119-131 (measured)', 'qwen-7b-8b', 'llama.cpp', 'RTX 4090', 119, 131, false],
    ['engines.md', enginesMd, 'RTX 5070 12 GB | 90-99 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RTX 5070', 90, 99, true],
    ['engines.md', enginesMd, 'RTX 5080 16 GB | 129-142 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RTX 5080', 129, 142, true],
    ['engines.md', enginesMd, 'RTX 5090 32 GB | 210-231 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RTX 5090', 210, 231, true],
    ['engines.md', enginesMd, 'RX 7900 XTX 24 GB | 119-147 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'RX 7900 XTX', 119, 147, true],
    ['engines.md', enginesMd, 'M1 10-11', 'qwen-7b-8b', 'llama.cpp', 'Apple M1', 10, 11, true],
    ['engines.md', enginesMd, 'M1 Pro 25-28', 'qwen-7b-8b', 'llama.cpp', 'Apple M1 Pro', 25, 28, true],
    ['engines.md', enginesMd, 'M1 Max 38-47', 'qwen-7b-8b', 'llama.cpp', 'Apple M1 Max', 38, 47, true],
    ['engines.md', enginesMd, 'M2 15-17', 'qwen-7b-8b', 'llama.cpp', 'Apple M2', 15, 17, true],
    ['engines.md', enginesMd, 'M2 Pro 27-30', 'qwen-7b-8b', 'llama.cpp', 'Apple M2 Pro', 27, 30, true],
    ['engines.md', enginesMd, 'M2 Max 43-51', 'qwen-7b-8b', 'llama.cpp', 'Apple M2 Max', 43, 51, true],
    ['engines.md', enginesMd, 'M3 15-16', 'qwen-7b-8b', 'llama.cpp', 'Apple M3', 15, 16, true],
    ['engines.md', enginesMd, 'M3 Pro 21-24', 'qwen-7b-8b', 'llama.cpp', 'Apple M3 Pro', 21, 24, true],
    ['engines.md', enginesMd, 'M3 Max 40-51', 'qwen-7b-8b', 'llama.cpp', 'Apple M3 Max', 40, 51, true],
    ['engines.md', enginesMd, 'M4 17-19', 'qwen-7b-8b', 'llama.cpp', 'Apple M4', 17, 19, true],
    ['engines.md', enginesMd, 'M4 Pro 35-39', 'qwen-7b-8b', 'llama.cpp', 'Apple M4 Pro', 35, 39, true],
    ['engines.md', enginesMd, 'M4 Max 49-64', 'qwen-7b-8b', 'llama.cpp', 'Apple M4 Max', 49, 64, true],
    ['engines.md', enginesMd, '8-14 (estimated)', 'qwen-7b-8b', 'llama.cpp', 'CPU only (dual-channel DDR5)', 8, 14, true],
    ['models.md', modelsMd, 'RTX 3060 12 GB | 58-64 (measured, Strata)', 'qwen3.6-35b-a3b', 'Strata', 'RTX 3060', 58, 64, false],
    ['models.md', modelsMd, 'Radeon AI PRO R9700 32 GB | 118-184 (measured; 118 plain, 184 with drafting)', 'qwen3.6-35b-a3b', 'Strata', 'Radeon AI PRO R9700', 118, 184, false],
    ['models.md', modelsMd, 'RTX 3090 at about 167-173 tok/s (measured)', 'qwen3.6-35b-a3b', 'llama.cpp', 'RTX 3090', 167, 173, false],
    ['models.md', modelsMd, 'RTX 5090 32 GB | 90-262 (measured; 90 plain, 262 with drafting)', 'qwen3.8-27b-dense', 'Basalt', 'RTX 5090', 90, 262, false],
    ['models.md', modelsMd, 'RTX 5090 32 GB | 313-445 (measured)', 'qwen4-35b-a3b', 'Basalt', 'RTX 5090', 313, 445, false],
    ['models.md', modelsMd, 'RTX 5060 Ti 16 GB | 128-218 (measured)', 'gemma-4-26b-a4b', 'Basalt', 'RTX 5060 Ti', 128, 218, false],
    ['models.md', modelsMd, 'RTX 5090 32 GB | 380-705 (measured)', 'gemma-4-26b-a4b', 'Basalt', 'RTX 5090', 380, 705, false],
    ['getting-started.md', gettingStartedMd, 'RTX 3060 about 54-59', 'qwen-7b-8b', 'llama.cpp', 'RTX 3060', 54, 59, true],
    ['troubleshooting.md', troubleshootingMd, 'RTX 4090 about 119-131 tok/s', 'qwen-7b-8b', 'llama.cpp', 'RTX 4090', 119, 131, false],
  ]
  // positive control: the guide text really carries the quoted line, and a
  // figure the table does not have would fail the row lookup
  for (const [file, md, line, cls, eng, gpu, lo, hi, est] of claims) {
    assert.ok(md.includes(line), `${file}: the quoted line is gone: ${line}`)
    const row = TABLE.find((r) => r.modelClass === cls && r.engine === eng && r.gpuClass === gpu
      && r.decodeTokS.low === lo && r.decodeTokS.high === hi && r.estimated === est)
    assert.ok(row, `${file}: ${line} has no row in the shipped table (${cls}/${eng}/${gpu})`)
  }
  // and the check itself catches an invented figure: the same predicate finds
  // the real 54-59 row and does not find a 55-59 one
  const lookup = (lo, hi) => TABLE.find((r) => r.modelClass === 'qwen-7b-8b' && r.engine === 'llama.cpp' && r.gpuClass === 'RTX 3060'
    && r.decodeTokS.low === lo && r.decodeTokS.high === hi)
  assert.ok(lookup(54, 59), 'positive control failed: the real row was not found')
  assert.equal(lookup(55, 59), undefined, 'positive control failed: a wrong figure was found in the table')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed === 0) console.log('ALL_SPEED_ESTIMATE_TESTS_PASSED')
process.exit(failed === 0 ? 0 : 1)