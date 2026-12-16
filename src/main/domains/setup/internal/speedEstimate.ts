/**
 * Row 73 (speed-estimates) part 2: the pure estimator.
 *
 * estimateSpeed(hardware, engine, model) -> { low, high, basis, source } or
 * null. Every figure comes from the sourced table src/shared/benchmarks.json
 * (row 73 item 1, transcribed from the benchmark research collected on
 * 2026-12-16); nothing here invents a number. The matching
 * rules are the row's: same GPU class first, else the same VRAM class scaled
 * by memory bandwidth, else none (null, and the UI shows nothing).
 *
 * Pure: the table is imported as data (like catalog.json in catalog.ts), so
 * the unit tests feed HardwareReport fixtures and never touch a network, a
 * real engine or a port.
 */
import type { CatalogModel, EngineId, HardwareReport, SpeedEstimate } from '../../../../shared/contracts/setup'
import { roundTok } from '../../../../shared/speedText'
import rawBenchmarks from '../../../../shared/benchmarks.json' with { type: 'json' }

/** One row of src/shared/benchmarks.json (the research table's shape). */
export interface BenchmarkRow {
  gpuClass: string
  vramGB: number
  /** GB/s, or null when the research does not state it (then the class can
      never be a scaling base or target) */
  bandwidthGBs: number | null
  engine: string
  modelClass: string
  model: string
  quant: string
  decodeTokS: { low: number; high: number }
  estimated: boolean
  date: string
  sources: string[]
  note: string
}

const BENCHMARKS = rawBenchmarks as BenchmarkRow[]

/** The research's CPU-only class ('CPU only (dual-channel DDR5)'). */
export const CPU_ONLY_CLASS = 'CPU only (dual-channel DDR5)'

/**
 * The card class from a product name: 'NVIDIA GeForce RTX 3060' -> 'RTX 3060',
 * 'NVIDIA RTX 5060 Ti' -> 'RTX 5060 Ti', 'AMD Radeon RX 7900 XTX' ->
 * 'RX 7900 XTX', 'Radeon AI PRO R9700' -> 'Radeon AI PRO R9700'. A name that
 * cannot be read (rocm-smi fallback 'card0', Intel, empty) has no class: the
 * estimator then shows no figure instead of guessing one (row 73 item 2).
 */
export function gpuClassOf(vendor: string, name: string): string | null {
  if (typeof name !== 'string') return null
  if (vendor === 'nvidia') {
    const m = name.match(/\bRTX\s*(\d{4})(\s*Ti(?:\s*SUPER)?)?\b/i)
    if (!m) return null
    const suffix = m[2] ? ` ${m[2].replace(/\s+/g, ' ').trim()}` : ''
    return `RTX ${m[1]}${suffix}`
  }
  if (vendor === 'amd') {
    if (/\bAI\s*PRO\s*R9700\b/i.test(name)) return 'Radeon AI PRO R9700'
    const m = name.match(/\bRX\s*(\d{4})(\s*XTX|\s*XT)?\b/i)
    if (!m) return null
    const suffix = m[2] ? ` ${m[2].replace(/\s+/g, ' ').trim()}` : ''
    return `RX ${m[1]}${suffix}`
  }
  return null
}

/**
 * The Apple chip class from the brand string hardware.ts keeps in cpuModel on
 * an Apple silicon Mac ('Apple M4 Pro' -> 'Apple M4 Pro'). The chip is the
 * match: the table's Apple vramGB is a typical config, not a requirement (the
 * table's own note says so).
 */
export function appleChipClass(cpuModel: string): string | null {
  if (typeof cpuModel !== 'string') return null
  const m = cpuModel.match(/\bM(\d)(?:\s*(Pro|Max|Ultra))?\b/)
  if (!m) return null
  return `Apple M${m[1]}${m[2] ? ` ${m[2]}` : ''}`
}

/**
 * The table's model class for a catalog model, or null when the table has no
 * class for it (Inkling, Hy4-Flash, Gemma 3 4B, the 1-4B models: the estimator
 * then shows nothing, never a figure borrowed from another size). The explicit
 * rules come first; the generic size rules only fire for the sizes the table
 * carries (7/8B, 14B, 32B dense), and a Qwen/Llama model of another size is
 * null.
 */
export function modelClassOf(model: CatalogModel): string | null {
  const text = `${model.id} ${model.label}`.toLowerCase()
  if (/qwen3\.6-35b-a3b|qwen36-35b/.test(text)) return 'qwen3.6-35b-a3b'
  if (/qwen4-35b-a3b|qwen4 35b a3b/.test(text)) return 'qwen4-35b-a3b'
  if (/qwen3\.8-27b|qwen38-27b/.test(text)) return 'qwen3.8-27b-dense'
  if (/gemma-4-26b-a4b|gemma 4 26b a4b/.test(text)) return 'gemma-4-26b-a4b'
  if (/qwen3-30b-a3b/.test(text)) return 'qwen3-30b-a3b'
  if (/gpt-oss-20b/.test(text)) return 'gpt-oss-20b'
  const sizeMatch = text.match(/\b(\d+(?:\.\d+)?)b\b/)
  const size = sizeMatch ? Number(sizeMatch[1]) : null
  const isQwenOrLlama = /qwen|llama/.test(text)
  if (size !== null && isQwenOrLlama) {
    if (size === 7 || size === 8) return 'qwen-7b-8b' // the table's class: 'Qwen 7B/8B or Llama 3.1 8B'
    if (size === 14) return 'qwen-14b'
    if (size === 32) return 'qwen-32b-dense'
  }
  return null
}

/**
 * The table engine strings for a purr engine, in preference order. Ollama
 * wraps llama.cpp (research: 'Ollama wraps llama.cpp: 2-6 % slower on dense
 * models'), so its Ollama rows are tried first and the llama.cpp rows are the
 * documented fallback, with that fact in the note. Strata and Basalt have
 * their own engines and never borrow. vLLM is never recommended (plan §3).
 */
function tableEngines(engine: EngineId): string[] {
  switch (engine) {
    case 'llamacpp': return ['llama.cpp']
    case 'ollama': return ['Ollama', 'llama.cpp']
    case 'strata': return ['Strata']
    case 'basalt': return ['Basalt']
    default: return []
  }
}

/**
 * Memory bandwidth (GB/s) the research states for classes the table has no
 * row for: the sibling-card scaling notes of benchmarks.md ('no 3070 row:
 * 3060 x 448/360', '4060 Ti 64.0 x 272/288', '4070 Ti SUPER 132.9 x 504/672').
 * These are the research's own hardware figures, used only to scale a figure
 * from another card, never shown as a speed of their own.
 */
const STATED_BANDWIDTH: Record<string, number> = {
  'RTX 4060 Ti': 288,
  'RTX 4070 Ti SUPER': 672,
}

/** The stated bandwidth of a class at this VRAM size, or null (sourced
    figures only). The VRAM size is part of the match: an RTX 3060 8 GB has
    less bandwidth than the 12 GB card the table measured. */
function bandwidthOf(gpuClass: string, vramGB: number): number | null {
  for (const row of BENCHMARKS) if (row.gpuClass === gpuClass && row.vramGB === vramGB) return row.bandwidthGBs
  return STATED_BANDWIDTH[gpuClass] ?? null
}

/** Measured rows beat estimated ones; among equals the narrower range wins. */
function bestOf(rows: BenchmarkRow[]): BenchmarkRow {
  let best = rows[0]
  for (const r of rows.slice(1)) {
    if (!r.estimated && best.estimated) best = r
    else if (r.estimated === best.estimated && r.decodeTokS.high - r.decodeTokS.low < best.decodeTokS.high - best.decodeTokS.low) best = r
  }
  return best
}

/**
 * The model classes the bandwidth scaling may be applied to. The research's
 * scaling formula is stated for dense models fully in VRAM ('Scaling formula
 * (dense models)': tok/s is roughly bandwidth / bytes read per token). MoE
 * hybrids (experts in system RAM: CPU, RAM and PCIe decide), speculative
 * decoding (gain depends on the text) and the Strata/Basalt packs are not
 * bandwidth-proportional, so they only ever match their exact card.
 */
const SCALABLE_CLASSES = new Set(['llama-2-7b-ref', 'qwen-7b-8b', 'qwen-14b', 'qwen-32b-dense'])
const SCALABLE_ENGINES = new Set(['llama.cpp', 'Ollama'])

const OLLAMA_FALLBACK_NOTE = 'Ollama runs the same llama.cpp backend; the figure is from llama.cpp (research: Ollama is a few percent slower on dense models)'

/**
 * Row 73 item 2. Returns null (show nothing) when the machine's card class,
 * the engine or the model has no basis in the table.
 */
export function estimateSpeed(hw: HardwareReport, engine: EngineId, model: CatalogModel): SpeedEstimate | null {
  const modelClass = modelClassOf(model)
  if (!modelClass) return null
  const engines = tableEngines(engine)
  if (engines.length === 0) return null

  // the machine: the largest discrete GPU (the same pick as hardwareBudget),
  // else the Apple chip, else the CPU-only class
  let gpuClass: string | null = null
  let vramGB = 0
  let bandwidth: number | null = null
  const discrete = hw.gpus.filter((g) => (g.vendor === 'nvidia' || g.vendor === 'amd') && g.vramMiB > 0)
  if (discrete.length > 0) {
    let largest = discrete[0]
    for (const g of discrete) if (g.vramMiB > largest.vramMiB) largest = g
    gpuClass = gpuClassOf(largest.vendor, largest.name)
    vramGB = Math.round(largest.vramMiB / 1024)
    bandwidth = gpuClass !== null ? bandwidthOf(gpuClass, vramGB) : null
  } else if (hw.platform === 'darwin' && hw.arch === 'arm64') {
    gpuClass = appleChipClass(hw.cpuModel)
  } else {
    gpuClass = CPU_ONLY_CLASS
  }
  if (gpuClass === null) return null // a class that cannot be read has no figure

  for (let i = 0; i < engines.length; i++) {
    const eng = engines[i]
    const rows = BENCHMARKS.filter((r) => r.engine === eng && r.modelClass === modelClass)
    if (rows.length === 0) continue

    // 1. same GPU: a row for this exact card class
    // (a discrete card must also have the row's VRAM size: an RTX 3060 8 GB
    // is not the 12 GB card that was measured; the Apple vramGB is only a
    // typical config, so the chip alone is the match there)
    const exact = rows.filter((r) => r.gpuClass === gpuClass && (discrete.length === 0 || r.vramGB === vramGB))
    if (exact.length > 0) {
      const row = bestOf(exact)
      const note = [row.note, i > 0 ? OLLAMA_FALLBACK_NOTE : ''].filter(Boolean).join('. ')
      // a llama.cpp figure shown for Ollama is not an Ollama measurement
      // (research: Ollama is a few percent slower), so it is an estimate
      const estimated = row.estimated || i > 0
      return {
        low: row.decodeTokS.low,
        high: row.decodeTokS.high,
        basis: estimated ? 'estimated' : 'measured',
        source: row.sources.join(' | '),
        date: row.date,
        ...(note ? { note } : {}),
      }
    }

    // 2. same VRAM class, scaled by memory bandwidth (discrete GPUs only; the
    // Apple vramGB is a typical config, not a class to scale across; dense
    // llama.cpp/Ollama classes only, see SCALABLE_CLASSES)
    if (discrete.length > 0 && bandwidth !== null && SCALABLE_CLASSES.has(modelClass) && SCALABLE_ENGINES.has(eng)) {
      const sameVram = rows.filter((r) => r.vramGB === vramGB && r.bandwidthGBs !== null && r.bandwidthGBs > 0)
      if (sameVram.length > 0) {
        // the closest bandwidth first, measured first
        let base = sameVram[0]
        for (const r of sameVram.slice(1)) {
          if (!r.estimated && base.estimated) base = r
          else if (r.estimated === base.estimated && Math.abs(r.bandwidthGBs! - bandwidth) < Math.abs(base.bandwidthGBs! - bandwidth)) base = r
        }
        const factor = bandwidth / base.bandwidthGBs!
        const low = Math.max(roundTok(base.decodeTokS.low * factor), 0.1)
        const high = Math.max(roundTok(base.decodeTokS.high * factor), low)
        const scaling = `scaled from the ${base.gpuClass} figure by memory bandwidth (${bandwidth} GB/s on this card, ${base.bandwidthGBs} GB/s there)`
        const note = [scaling, base.note, i > 0 ? OLLAMA_FALLBACK_NOTE : ''].filter(Boolean).join('. ')
        return {
          low,
          high,
          basis: 'estimated',
          source: base.sources.join(' | '),
          date: base.date,
          ...(note ? { note } : {}),
        }
      }
    }
  }
  return null
}