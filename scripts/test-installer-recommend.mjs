#!/usr/bin/env node
/**
 * Row 71 (installer-recommendations): the unit table GPU -> recommendation
 * the row asks for (README row 71 part 4): 3060 12 GB, 3090 24 GB, 4090
 * 24 GB, 5070 12 GB, 5090 32 GB, AMD, Apple M-series 16/32 GB, CPU-only
 * 16 GB RAM - against the SHIPPED catalog (src/main/domains/setup/internal/
 * catalog.json), never a fixture catalog: the owner rule names real packs
 * ("12 GB -> a Qwen around 8-14B quant, 24 GB -> around 32B, 32 GB on a
 * 5090 -> the larger Qwen/Inkling pack"), so the test must see the real
 * names and sizes. Pack names and sizes come from the catalog only (the
 * engine docs' transcription, validateCatalog-checked); nothing is invented
 * here.
 *
 * Owner rule 2026-12-16 (row 71 part 1):
 *  - RTX 30 series -> Strata first, with a Qwen/Inkling pack sized to VRAM;
 *  - RTX 50 series (Blackwell, compute 12.x) -> Basalt first, Strata second;
 *  - other NVIDIA, AMD, Apple silicon, CPU-only: the current rules;
 *  - the model fits the VRAM with room for context;
 *  - the existing unsupported-engine reasons stay (Basalt needs Blackwell).
 *
 * Pattern of scripts/test-setup.mjs: the resolve hook for extensionless
 * relative .ts specifiers, dynamic imports, a check() helper. Pure functions
 * only: no network, no real engines, no ports, no ~/.config/purr.
 * Run: node scripts/test-installer-recommend.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'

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

const recommendMod = await import('../src/main/domains/setup/internal/recommend.ts')
const {
  recommend, tooLargeOptions, hardwareBudget,
  isBlackwellNvidia, hasRtx30Series, ownerRuleWhy, unsupportedReasonFor,
} = recommendMod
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

/** Un HardwareReport complet (aceeasi forma ca probeHardware in productie). */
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
// Blackwell: driver 580+ si glibc 2.38+ (isBasaltSupported), ca in producție
const blackwell = (name, vramMiB, ramMiB = 65536) =>
  hw({ totalRamMiB: ramMiB, glibc: '2.39', gpus: [{ vendor: 'nvidia', name, vramMiB, computeCap: '12.0', driver: '580.65.02' }] })
const HW_5070 = blackwell('NVIDIA GeForce RTX 5070', 12288, 32768)
const HW_5090 = blackwell('NVIDIA RTX 5090', 32768)
const HW_AMD = hw({ gpus: [{ vendor: 'amd', name: 'AMD Radeon RX 9070', vramMiB: 16384 }], totalRamMiB: 32768 })
const apple = (unifiedMiB) => hw({ platform: 'darwin', arch: 'arm64', totalRamMiB: unifiedMiB, unifiedMiB, gpus: [{ vendor: 'apple', name: 'Apple Silicon', vramMiB: 0 }] })
const HW_APPLE16 = apple(16384)
const HW_APPLE32 = apple(32768)
const HW_CPU16 = hw({})

/* ================= detection helpers (row 71 part 1) ================= */

await check('row 71: isBlackwellNvidia sees compute 12.x and nothing else', () => {
  assert.equal(isBlackwellNvidia(HW_5090), true)
  assert.equal(isBlackwellNvidia(HW_5070), true)
  assert.equal(isBlackwellNvidia(HW_3060), false) // 8.6
  assert.equal(isBlackwellNvidia(HW_4090), false) // 8.9 (Ada, nu Blackwell)
  assert.equal(isBlackwellNvidia(hw({ gpus: [{ vendor: 'nvidia', name: 'NVIDIA T4', vramMiB: 16384, computeCap: '7.5' }] })), false)
  assert.equal(isBlackwellNvidia(hw({ gpus: [{ vendor: 'amd', name: 'AMD Radeon RX 9070', vramMiB: 16384 }] })), false)
  assert.equal(isBlackwellNvidia(hw({})), false)
  // un compute lipsa nu e Blackwell (nu se presupune)
  assert.equal(isBlackwellNvidia(hw({ gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 5090', vramMiB: 32768 }] })), false)
})

await check('row 71: hasRtx30Series reads the product name, never guesses', () => {
  assert.equal(hasRtx30Series(HW_3060), true)
  assert.equal(hasRtx30Series(HW_3090), true)
  assert.equal(hasRtx30Series(hw({ gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3050', vramMiB: 8192, computeCap: '8.6' }] })), true)
  assert.equal(hasRtx30Series(HW_4090), false)
  assert.equal(hasRtx30Series(HW_5090), false)
  // AMD / Apple / fara nume: regula RTX 30 nu se aplica
  assert.equal(hasRtx30Series(HW_AMD), false)
  assert.equal(hasRtx30Series(HW_APPLE16), false)
  assert.equal(hasRtx30Series(hw({ gpus: [{ vendor: 'nvidia', name: 'card0', vramMiB: 12288, computeCap: '8.6' }] })), false)
})

await check('row 71: the existing unsupported-engine reasons stay', () => {
  // row 71 part 1: "Keep the existing unsupported-engine reasons (Basalt
  // needs Blackwell)"
  assert.equal(unsupportedReasonFor('basalt', HW_3060), 'Basalt needs an NVIDIA Blackwell GPU (compute 12.x)')
  assert.equal(unsupportedReasonFor('basalt', HW_4090), 'Basalt needs an NVIDIA Blackwell GPU (compute 12.x)')
  const oldDriver = hw({ glibc: '2.39', gpus: [{ vendor: 'nvidia', name: 'NVIDIA RTX 5090', vramMiB: 32768, driver: '570.86.02', computeCap: '12.0' }] })
  assert.equal(unsupportedReasonFor('basalt', oldDriver), 'Basalt needs an NVIDIA driver 580 or newer')
  const oldGlibc = hw({ glibc: '2.35', gpus: [{ vendor: 'nvidia', name: 'NVIDIA RTX 5090', vramMiB: 32768, driver: '580.65.02', computeCap: '12.0' }] })
  assert.equal(unsupportedReasonFor('basalt', oldGlibc), 'Basalt needs glibc 2.38 on Linux')
  assert.equal(unsupportedReasonFor('basalt', HW_5090), undefined)
})

/* ================= the row's table: GPU -> recommendation ================= */

await check('row 71 table: RTX 3060 12 GB -> Strata first, the pack sized to the card, RTX 30 why', () => {
  const recs = recommend({ hardware: HW_3060, engines: [], catalog: CATALOG })
  assert.deepStrictEqual(recs.map((r) => r.engine), ['strata', 'ollama', 'llamacpp'])
  // 12 GB VRAM + 32 GiB RAM: Strata's Qwen3.6-35B-A3B UD-Q4_K_XL (Strata
  // docs/MODELS.md: 22.9 GB file, 32 GB RAM, measured on an RTX 3060 12 GB);
  // owner rule: "Strata with a Qwen model sized to the VRAM"
  assert.equal(recs[0].model.id, 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  assert.equal(recs[0].fit, 'gpu')
  assert.equal(recs[0].why, 'Strata is the fastest engine for RTX 30 cards')
  assert.equal(recs[1].model.id, 'ollama-qwen3-8b') // 6008 MiB, cel mai mare care intra
  assert.equal(recs[2].model.id, 'llamacpp-llama-3.1-8b-instruct-q4-km')
  assert.equal(recs[1].why, undefined)
})

await check('row 71 table: RTX 3090 24 GB -> Strata first, the 24 GB pack (around 32B class)', () => {
  const recs = recommend({ hardware: HW_3090, engines: [], catalog: CATALOG })
  assert.deepStrictEqual(recs.map((r) => r.engine), ['strata', 'ollama', 'llamacpp'])
  // 24 GB VRAM: the Qwen pack wins over Inkling SQ-20 on an RTX 30 card
  // (owner rule); on a 4090 (current rules) SQ-20 stays, see below
  assert.equal(recs[0].model.id, 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  assert.equal(recs[0].why, 'Strata is the fastest engine for RTX 30 cards')
})

await check('row 71 table: RTX 4090 24 GB keeps the current rules (Strata first, no RTX 30 why)', () => {
  const recs = recommend({ hardware: HW_4090, engines: [], catalog: CATALOG })
  // "other NVIDIA ... keep the current rules": ordinea §3 pune Strata primul
  assert.deepStrictEqual(recs.map((r) => r.engine), ['strata', 'ollama', 'llamacpp'])
  assert.equal(recs[0].model.id, 'strata-inkling-2-mini-sq-20')
  // regula why e pentru serierile numite de owner (RTX 30 / RTX 50); pe
  // Ada (4090) nu se afirma nimic
  assert.equal(recs[0].why, undefined)
  assert.ok(recs[0].reason.includes('Fits in'))
})

await check('row 71 table: RTX 5070 12 GB -> Blackwell basalt-first, dar niciun pack Basalt nu intra in 12 GB', () => {
  const recs = recommend({ hardware: HW_5070, engines: [], catalog: CATALOG })
  // Basalt e suportat pe 5070 (compute 12.0, driver 580, glibc 2.39), dar
  // cel mai mic pack documentat (Gemma 4 12B, 15778 MiB) nu intra in
  // 12288 MiB VRAM: Strata devine prima recomandare care intra, cu pack-ul
  // Qwen (Strata second on RTX 50, Qwen preferred)
  assert.ok(!recs.some((r) => r.engine === 'basalt'), JSON.stringify(recs.map((r) => r.model.id)))
  assert.equal(recs[0].engine, 'strata')
  assert.equal(recs[0].model.id, 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  // the same card with 16 GiB RAM: the Qwen pack's 32 GB RAM is not met,
  // so the pick falls back to Inkling SQ-10 (never an invented Qwen)
  const recs16 = recommend({ hardware: { ...HW_5070, totalRamMiB: 16384 }, engines: [], catalog: CATALOG })
  assert.equal(recs16[0].model.id, 'strata-inkling-2-mini-sq-10')
  assert.equal(recs[0].why, undefined) // 'RTX 5070' nu e RTX 30
  // positive control: acelasi 5070 cu un pack Basalt care intra ar urca
  // (ordinea basalt-first vine din isBlackwellNvidia, nu din catalog)
  const tinyBasalt = [{
    id: 'fx-basalt-tiny', engine: 'basalt', label: 'Tiny Basalt pack', sizeBytes: 1000000000,
    minVramMiB: 8000, minRamMiB: 8000, context: 8192,
    source: { kind: 'hf', repo: 'fx/b', file: 'fx.basalt', sha256: 'e'.repeat(64) },
    sourceUrl: 'https://example.invalid/tree/main', checkedAt: '2026-12-15',
  }]
  const recsTiny = recommend({ hardware: HW_5070, engines: [], catalog: tinyBasalt })
  assert.equal(recsTiny[0].engine, 'basalt')
  assert.equal(recsTiny[0].why, 'Basalt is the first choice for RTX 50 (Blackwell) cards')
})

await check('row 71 table: RTX 5090 32 GB -> Basalt first (the larger pack), Strata second', () => {
  const recs = recommend({ hardware: HW_5090, engines: [], catalog: CATALOG })
  assert.deepStrictEqual(recs.map((r) => r.engine), ['basalt', 'strata', 'ollama'])
  // 32 GB VRAM: the larger Qwen pack Basalt ships that fits: Qwen3.8-27B
  // QUASAR (23196 MiB); Qwen4 35B (37711 MiB) does not fit 32 GB. Gemma 4
  // 31B (28656) fits too but the owner rule asks for the Qwen pack
  assert.equal(recs[0].model.id, 'basalt-qwen3.8-27b-quasar-nvfp4')
  assert.equal(recs[0].why, 'Basalt is the first choice for RTX 50 (Blackwell) cards')
  // Strata second, with its Qwen pack (32768 RAM <= 65536)
  assert.equal(recs[1].model.id, 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  assert.equal(recs[2].model.id, 'ollama-qwen3-8b')
})

await check('row 71 table: AMD RX 9070 16 GB keeps the current rules (Strata first on the supported list)', () => {
  const recs = recommend({ hardware: HW_AMD, engines: [], catalog: CATALOG })
  assert.deepStrictEqual(recs.map((r) => r.engine), ['strata', 'ollama', 'llamacpp'])
  // 16 GB VRAM: SQ-15 (16384 minim) e cel mai mare care intra; SQ-20 (24576) nu
  assert.equal(recs[0].model.id, 'strata-inkling-2-mini-sq-15')
  assert.equal(recs[0].why, undefined) // AMD nu e RTX 30
})

await check('row 71 table: Apple M-series 16 GB -> unified budget, Ollama first (no Strata pack fits)', () => {
  const recs = recommend({ hardware: HW_APPLE16, engines: [], catalog: CATALOG })
  // buget unificat floor(16384*0.7) = 11468: SQ-10 cere 16384 minRam -> picat
  assert.deepStrictEqual(recs.map((r) => r.engine), ['ollama', 'llamacpp'])
  assert.equal(recs[0].fit, 'unified')
  assert.equal(recs[0].model.id, 'ollama-qwen3-8b')
  assert.equal(recs[1].model.id, 'llamacpp-llama-3.1-8b-instruct-q4-km')
})

await check('row 71 table: Apple M-series 32 GB -> Strata first (SQ-10 fits the unified budget)', () => {
  const recs = recommend({ hardware: HW_APPLE32, engines: [], catalog: CATALOG })
  // buget unificat floor(32768*0.7) = 22937: SQ-10 (16384 minRam) intra,
  // SQ-15 (24576 minRam) nu
  assert.deepStrictEqual(recs.map((r) => r.engine), ['strata', 'ollama', 'llamacpp'])
  assert.equal(recs[0].model.id, 'strata-inkling-2-mini-sq-10')
  assert.equal(recs[0].fit, 'unified')
})

await check('row 71 table: CPU-only 16 GB RAM -> Ollama first, llama.cpp second (current rules)', () => {
  const recs = recommend({ hardware: HW_CPU16, engines: [], catalog: CATALOG })
  // buget cpu floor(16384*0.6) = 9830
  assert.deepStrictEqual(recs.map((r) => r.engine), ['ollama', 'llamacpp'])
  assert.equal(recs[0].fit, 'cpu')
  assert.equal(recs[0].model.id, 'ollama-qwen3-8b') // 6008 <= 9830
  assert.equal(recs[1].model.id, 'llamacpp-llama-3.1-8b-instruct-q4-km') // 5717 <= 9830
  assert.ok(!recs.some((r) => r.engine === 'strata' || r.engine === 'basalt' || r.engine === 'vllm'))
})

/* ================= sizing rule and the RAM-offload pack ================= */

await check('row 71: on a GPU budget the pack is sized to the VRAM, not the download size', () => {
  // 3060 12 GB CU 64 GiB RAM: si SQ-10 (12288 VRAM) si Hy4-Flash SQ-64
  // (8192 VRAM + 65536 RAM) intra; castiga pack-ul dimensionat pe VRAM
  // (fara pack-ul Qwen, ca sa ramana testul regulii de VRAM; Qwen are testul lui)
  const noQwen = CATALOG.filter((m) => m.id !== 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  const ram64 = { ...HW_3060, totalRamMiB: 65536 }
  const recs = recommend({ hardware: ram64, engines: [], catalog: noQwen })
  assert.equal(recs[0].model.id, 'strata-inkling-2-mini-sq-10')
  // positive control: pe un card de 8 GiB CU 64 GiB RAM, singurul pack Strata
  // care intra e Hy4-Flash SQ-64 (facept pentru el: 8+ GiB GPU + 64 GiB RAM)
  const rtx4060ram64 = hw({ totalRamMiB: 65536, gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4060', vramMiB: 8192, driver: '620.85.02', computeCap: '8.9' }] })
  const recs8 = recommend({ hardware: rtx4060ram64, engines: [], catalog: CATALOG })
  assert.equal(recs8[0].engine, 'strata')
  assert.equal(recs8[0].model.id, 'strata-hy4-flash-sq-64')
})

await check('row 71 review: the Qwen preference is only for Strata/Basalt on RTX 30 and RTX 50', () => {
  // 4090 (Ada) keeps the current rules: the VRAM-sized Inkling SQ-20 even
  // though the Qwen pack fits too
  const recs4090 = recommend({ hardware: { ...HW_4090, totalRamMiB: 65536 }, engines: [], catalog: CATALOG })
  assert.equal(recs4090[0].model.id, 'strata-inkling-2-mini-sq-20')
  // AMD RX 9070 16 GB + 32 GiB RAM: SQ-15 stays (current rules)
  assert.equal(recommend({ hardware: HW_AMD, engines: [], catalog: CATALOG })[0].model.id, 'strata-inkling-2-mini-sq-15')
  // ollama / llama.cpp alternatives on an RTX 30 card are untouched
  const recs3060 = recommend({ hardware: HW_3060, engines: [], catalog: CATALOG })
  assert.equal(recs3060[2].model.id, 'llamacpp-llama-3.1-8b-instruct-q4-km')
})

await check('row 71 review: Strata Qwen3.6 never on a Mac (Strata: the Mac engine does not run it)', () => {
  const mac64 = apple(65536) // budget floor(65536*0.7) = 45875 >= 32768: would fit by size
  const recs = recommend({ hardware: mac64, engines: [], catalog: CATALOG })
  assert.ok(!recs.some((r) => r.model.id === 'strata-qwen3.6-35b-a3b-ud-q4-k-xl'), JSON.stringify(recs.map((r) => r.model.id)))
  assert.equal(recs[0].engine, 'strata') // Strata still runs its Inkling packs there
  const tl = tooLargeOptions({ hardware: HW_APPLE16, catalog: CATALOG })
  assert.ok(!tl.some((t) => t.model.id === 'strata-qwen3.6-35b-a3b-ud-q4-k-xl'))
  // positive control: the same size on a Linux NVIDIA box is offered
  assert.ok(recommend({ hardware: HW_3090, engines: [], catalog: CATALOG }).some((r) => r.model.id === 'strata-qwen3.6-35b-a3b-ud-q4-k-xl'))
})

await check('row 71 review: the Qwen3.6 catalog entry matches Strata\'s installer pins', () => {
  // Strata 0.2.30 terminal/setup.py QWEN36_FILES: (22853663008, sha 55983c5a...),
  // OWN_PATH_FAMILIES.qwen36.models['UD-Q4_K_XL'].ram_gb = 32; also the HF
  // tree API of unsloth/Qwen3.6-35B-A3B-MTP-GGUF (checked 2026-12-16)
  const m = CATALOG.find((x) => x.id === 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  assert.ok(m)
  assert.equal(m.sizeBytes, 22853663008)
  assert.equal(m.minRamMiB, 32 * 1024)
  assert.deepStrictEqual(m.source, { kind: 'strata', family: 'qwen36', model: 'UD-Q4_K_XL' })
})

/* ================= the 'Too large' entries (row 71 part 2) ================= */

await check('row 71: tooLargeOptions names the closest pack that does not fit, with a reason', () => {
  // 3060 12 GB / 32 GiB RAM: Strata SQ-15 e cel mai aproape care nu intra
  // (4096 MiB VRAM lipsa); ollama/llamacpp intra cu totii -> nimic
  const tooLarge = tooLargeOptions({ hardware: HW_3060, catalog: CATALOG })
  assert.equal(tooLarge.length, 1)
  assert.equal(tooLarge[0].engine, 'strata')
  assert.equal(tooLarge[0].model.id, 'strata-inkling-2-mini-sq-15')
  assert.ok(/Too large/.test(tooLarge[0].reason), tooLarge[0].reason)
  assert.ok(tooLarge[0].reason.includes('16 GiB VRAM'), tooLarge[0].reason)
  assert.ok(tooLarge[0].reason.includes('12 GiB VRAM'), tooLarge[0].reason)
})

await check('row 71: tooLargeOptions is empty when every pack fits (positive control for the filter)', () => {
  // 128 GB VRAM + 256 GiB RAM: cel mai mare pack din catalog (SQ-128:
  // 124649 VRAM + 131072 RAM) intra; nu ramane nimic 'Too large'
  const huge = nvidia('NVIDIA GeForce RTX 3090', 131072, '8.6')
  const hugeHw = { ...huge, totalRamMiB: 262144 }
  assert.ok(CATALOG.every((m) => m.minVramMiB <= 131072 && m.minRamMiB <= 262144))
  assert.deepStrictEqual(tooLargeOptions({ hardware: hugeHw, catalog: CATALOG }), [])
  // si pe CPU-only 16 GB: tot ce nu intra e listat (qwen2.5 7b: 5491 <= 9830
  // intra; gemma3 4b 4220 intra) - deci gol si aici
  assert.deepStrictEqual(tooLargeOptions({ hardware: HW_CPU16, catalog: CATALOG }), [])
})

await check('row 71: tooLargeOptions skips unsupported engines and never recommends vllm', () => {
  // Basalt nesuportat pe 3060: niciun entry basalt, chiar daca pack-urile nu intra
  const tooLarge = tooLargeOptions({ hardware: HW_3060, catalog: CATALOG })
  assert.ok(!tooLarge.some((t) => t.engine === 'basalt' || t.engine === 'vllm'))
  // pe 5070 (Blackwell suportat): ambele motoare cu pack-uri care nu intra
  const tooLarge5070 = tooLargeOptions({ hardware: HW_5070, catalog: CATALOG })
  assert.deepStrictEqual(tooLarge5070.map((t) => t.engine), ['strata', 'basalt'])
  assert.equal(tooLarge5070.find((t) => t.engine === 'basalt').model.id, 'basalt-gemma-4-12b-it-f8') // cel mai mic care nu intra
})

/* ================= the why line (row 71 part 2) ================= */

await check('row 71: ownerRuleWhy only fires for the two named series', () => {
  assert.equal(ownerRuleWhy('strata', HW_3060), 'Strata is the fastest engine for RTX 30 cards')
  assert.equal(ownerRuleWhy('basalt', HW_5090), 'Basalt is the first choice for RTX 50 (Blackwell) cards')
  assert.equal(ownerRuleWhy('strata', HW_4090), undefined)
  assert.equal(ownerRuleWhy('basalt', HW_3060), undefined) // Basalt nici nesuportat, nici Blackwell
  assert.equal(ownerRuleWhy('ollama', HW_3060), undefined)
  assert.equal(ownerRuleWhy('strata', HW_5090), undefined) // Blackwell nu e RTX 30
})

await check('0.1.3: a PC sold as 32 GB (the OS reports about 31.1 GiB) still gets Strata Qwen3.6', () => {
  assert.equal(recommendMod.installedRamMiB(31850), 32768)
  assert.equal(recommendMod.installedRamMiB(30000), 30720) // not a 32 GB machine
  assert.equal(recommendMod.installedRamMiB(15500), 16384)
  const recs = recommend({ hardware: { ...HW_3060, totalRamMiB: 31850 }, engines: [], catalog: CATALOG })
  assert.equal(recs[0].model.id, 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
  // positive control: a real 24 GB machine does not
  const low = recommend({ hardware: { ...HW_3060, totalRamMiB: 24000 }, engines: [], catalog: CATALOG })
  assert.notEqual(low[0].model.id, 'strata-qwen3.6-35b-a3b-ud-q4-k-xl')
})

await check('row 71: budgets are unchanged (plan §3)', () => {
  assert.deepStrictEqual(hardwareBudget(HW_3060), { fit: 'gpu', miB: 12288, label: 'VRAM' })
  assert.deepStrictEqual(hardwareBudget(HW_APPLE16), { fit: 'unified', miB: Math.floor(16384 * 0.7), label: 'unified memory' })
  assert.deepStrictEqual(hardwareBudget(HW_CPU16), { fit: 'cpu', miB: Math.floor(16384 * 0.6), label: 'RAM' })
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed === 0) console.log('ALL_INSTALLER_RECOMMEND_TESTS_PASSED')
process.exit(failed === 0 ? 0 : 1)