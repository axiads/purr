/**
 * Row 17 (setup design §3 + decizia 1.9): recomandarea pura.
 * Bugetul, regulile de suport per motor si ordinea vin din plan; nimic din
 * acest modul nu face I/O, asa ca testele (S3) hranesc fixture-uri.
 *
 * Predicatele de suport (isStrataSupported etc.) stau aici pentru ca
 * recommend sa ramana pur; engines.ts (detectia) ii refoloseste.
 */
import type { CatalogModel, EngineId, EngineStatus, HardwareReport, Recommendation } from '../../../../shared/contracts/setup'

/** Motoarele caute de recommend, in ordinea planului §3 (strata > basalt > ollama > llamacpp). */
const RECOMMEND_ORDER: EngineId[] = ['strata', 'basalt', 'ollama', 'llamacpp']

/** computeCap "8.6" -> 8.6; lipsa/garbage -> null. */
export function parseComputeCap(cap: string | undefined): number | null {
  if (typeof cap !== 'string') return null
  const n = Number(cap.trim())
  return Number.isFinite(n) && n > 0 ? n : null
}

/** driver "620.85.02" -> 620; garbage -> null. */
export function parseDriverMajor(driver: string | undefined): number | null {
  if (typeof driver !== 'string') return null
  const m = driver.trim().match(/^(\d+)/)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n : null
}

/** glibc "2.35"/"2.38-4" >= major.minor cerut? Lipsa -> false (nu se presupune). */
export function glibcAtLeast(glibc: string | undefined, minMajor: number, minMinor: number): boolean {
  if (typeof glibc !== 'string') return false
  const m = glibc.trim().match(/^(\d+)\.(\d+)/)
  if (!m) return false
  const major = Number(m[1])
  const minor = Number(m[2])
  if (major !== minMajor) return major > minMajor
  return minor >= minMinor
}

/**
 * Lista cardurilor AMD supportate de Strata, din tabelul de hardware din
 * README-ul Strata (raw.githubusercontent.com/Niko1221/Strata/master README.md
 * :173 si :177, recitit 2026-12-15) + decizia architectului din QUESTIONS.md
 * (raspuns 2026-12-15): RX 6800/6900 sunt experimentale in Strata si NU
 * intra in lista; orice alt nume sau nume necitit nu e suportat.
 */
export const STRATA_AMD_CARD_LIST =
  'AMD Radeon RX 7700/7800/7900 (incl. XT/XTX/GRE), RX 9060/9070 (incl. XT), AI PRO R9700 or AMD Ryzen AI Max (Strix Halo)'

const STRATA_AMD_PATTERNS: RegExp[] = [
  /\bRX\s*7(?:700|800|900)\b/, // RX 7700/7800/7900; XT/XTX/GRE vin dupa numar, \b le exclude pe RX 7700S etc.
  /\bRX\s*9(?:060|070)\b/, // RX 9060/9070, incl. XT
  /\bAI\s*PRO\s*R9700\b/i,
  /\bRyzen\s*AI\s*Max\b/i,
  /\bStrix\s*Halo\b/i,
]

/** RX 6800/6900: experimentale in Strata (README.md:174), deci nesuportate. */
const STRATA_AMD_EXPERIMENTAL_RE = /\bRX\s*6(?:800|900)\b/

/**
 * Numele de produs AMD e cel din 'Card Series' al lui rocm-smi (hardware.ts).
 * Conventia cu parserul: cand numele nu se poate citi, hardware.ts lasa
 * numele = cheia cardului ('card0') + o nota; aici acel nume nu e pe nicio
 * lista, deci GPU-ul nu e suportat (decizia architectului, QUESTIONS.md).
 */
function isReadableAmdName(name: string): boolean {
  const t = name.trim()
  return !!t && t !== 'N/A' && !/^card\d+$/i.test(t)
}

/** Nume de produs AMD pe lista non-experimentala Strata? (pure, testabil) */
export function isAmdStrataCard(productName: string | undefined): boolean {
  if (typeof productName !== 'string' || !isReadableAmdName(productName)) return false
  return STRATA_AMD_PATTERNS.some((re) => re.test(productName))
}

/** GPU NVIDIA cu computeCap >= 7.5 (RTX 20+), AMD pe lista Strata, sau Apple Silicon. */
export function isStrataSupported(hw: HardwareReport): boolean {
  for (const g of hw.gpus) {
    if (g.vendor === 'nvidia') {
      const cap = parseComputeCap(g.computeCap)
      if (cap !== null && cap >= 7.5) return true
    }
    // AMD: doar cardurile din lista README-ului Strata (decizia architectului
    // din QUESTIONS.md, raspuns 2026-12-15); RX 6800/6900 (experimentale) si
    // orice alt nume - inclusiv un nume pe care rocm-smi nu l-a putut citi -
    // nu sunt suportate, cu un motiv in engleza care numeste lista.
    if (g.vendor === 'amd' && isAmdStrataCard(g.name)) return true
  }
  if (hw.platform === 'darwin' && hw.arch === 'arm64') return true
  return false
}

/** Basalt: NVIDIA Blackwell (compute 12.x), driver >= 580, glibc >= 2.38 sau Windows. */
export function isBasaltSupported(hw: HardwareReport): boolean {
  const blackwell = hw.gpus.some((g) => {
    if (g.vendor !== 'nvidia') return false
    const cap = parseComputeCap(g.computeCap)
    return cap !== null && Math.floor(cap) === 12
  })
  if (!blackwell) return false
  const driverOk = hw.gpus.some((g) => {
    const major = parseDriverMajor(g.driver)
    return g.vendor === 'nvidia' && major !== null && major >= 580
  })
  if (!driverOk) return false
  if (hw.platform === 'linux') return glibcAtLeast(hw.glibc, 2, 38)
  return hw.platform === 'win32'
}

/** vLLM: doar Linux + NVIDIA computeCap >= 7.5 (manager only, niciodata recomandat automat). */
export function isVllmSupported(hw: HardwareReport): boolean {
  if (hw.platform !== 'linux') return false
  return hw.gpus.some((g) => {
    if (g.vendor !== 'nvidia') return false
    const cap = parseComputeCap(g.computeCap)
    return cap !== null && cap >= 7.5
  })
}

/** Motivul pentru care un motor NU e suportat (undefined cand e suportat). */
export function unsupportedReasonFor(engine: EngineId, hw: HardwareReport): string | undefined {
  switch (engine) {
    case 'strata': {
      if (isStrataSupported(hw)) return undefined
      const amdGpus = hw.gpus.filter((g) => g.vendor === 'amd')
      if (amdGpus.length > 0) {
        // decizia architectului (QUESTIONS.md, raspuns 2026-12-15): motivul
        // in engleza numeste lista de carduri suportate
        if (amdGpus.some((g) => !isReadableAmdName(g.name))) {
          return `Strata could not read the AMD GPU product name from rocm-smi; it counts as supported only on: ${STRATA_AMD_CARD_LIST}`
        }
        const names = amdGpus.map((g) => g.name).join(', ')
        const experimental = amdGpus.some((g) => STRATA_AMD_EXPERIMENTAL_RE.test(g.name))
        return `Strata supports AMD only on: ${STRATA_AMD_CARD_LIST}${experimental ? ' (RX 6800/6900 are experimental in Strata)' : ''}; ${names} ${amdGpus.length > 1 ? 'are' : 'is'} not on that list`
      }
      return 'Strata needs an NVIDIA RTX 20+ card (compute 7.5+), a supported AMD card or Apple Silicon'
    }
    case 'basalt': {
      if (isBasaltSupported(hw)) return undefined
      const blackwell = hw.gpus.some((g) => {
        if (g.vendor !== 'nvidia') return false
        const cap = parseComputeCap(g.computeCap)
        return cap !== null && Math.floor(cap) === 12
      })
      if (!blackwell) return 'Basalt needs an NVIDIA Blackwell GPU (compute 12.x)'
      const driverOk = hw.gpus.some((g) => {
        const major = parseDriverMajor(g.driver)
        return g.vendor === 'nvidia' && major !== null && major >= 580
      })
      if (!driverOk) return 'Basalt needs an NVIDIA driver 580 or newer'
      if (hw.platform === 'linux') return 'Basalt needs glibc 2.38 on Linux'
      return 'Basalt needs Linux x86-64 or Windows 10 1903+'
    }
    case 'vllm':
      return isVllmSupported(hw) ? undefined : 'vLLM needs Linux with an NVIDIA GPU (compute 7.5+)'
    default:
      return undefined // ollama si llamacpp: mereu suportate (plan §3)
  }
}

export interface Budget {
  fit: 'gpu' | 'unified' | 'cpu'
  miB: number
  /** cuvantul afisat in reason: "VRAM" / "unified memory" / "RAM" */
  label: string
}

/** Bugetul din planul §3: cel mai mare GPU unic > 0, altfel Apple 70%, altfel 60% din RAM. */
export function hardwareBudget(hw: HardwareReport): Budget {
  const gpus = hw.gpus.filter((g) => (g.vendor === 'nvidia' || g.vendor === 'amd') && g.vramMiB > 0)
  if (gpus.length > 0) {
    let largest = gpus[0]
    for (const g of gpus) if (g.vramMiB > largest.vramMiB) largest = g
    return { fit: 'gpu', miB: largest.vramMiB, label: 'VRAM' }
  }
  if (hw.platform === 'darwin' && hw.arch === 'arm64' && hw.unifiedMiB && hw.unifiedMiB > 0) {
    return { fit: 'unified', miB: Math.floor(hw.unifiedMiB * 0.7), label: 'unified memory' }
  }
  return { fit: 'cpu', miB: Math.floor(hw.totalRamMiB * 0.6), label: 'RAM' }
}

/**
 * Review row 17 (F1): un pack Strata poarta doua cifre documentate ("Made
 * for"): placa grafica SI memoria sistemului (Hy4-Flash SQ-64 = 8+ GiB GPU
 * plus 64 GiB RAM, pentru ca tine expertii in RAM). Pe bugetul de GPU, un
 * pack Strata intra doar cand si RAM-ul masinii ajunge la minRamMiB; altfel
 * un card de 8-12 GiB primea recomandat un pack de 62 GB care cere 64 GiB
 * RAM. Intrarile ollama/hf au minRamMiB = greutati + rezerva (pentru CPU),
 * nu o cerinta de RAM langa GPU, deci regula ramane doar pentru strata.
 */
function fits(model: CatalogModel, budget: Budget, hw: HardwareReport): boolean {
  if (budget.fit !== 'gpu') return model.minRamMiB <= budget.miB
  if (model.minVramMiB > budget.miB) return false
  return model.engine !== 'strata' || model.minRamMiB <= hw.totalRamMiB
}

function requiredMiB(model: CatalogModel, budget: Budget): number {
  return budget.fit === 'gpu' ? model.minVramMiB : model.minRamMiB
}

function fmtGiB(mib: number): string {
  const g = mib / 1024
  const rounded = Math.round(g * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export interface RecommendInput {
  hardware: HardwareReport
  engines: EngineStatus[]
  catalog: CatalogModel[]
}

/**
 * §3: cel mai mare model din catalog care intra in buget, per motor suportat;
 * ordinea: un motor deja pornit cu model care intra > strata > basalt >
 * ollama > llamacpp; vllm niciodata; cel mult 3 ( cel mai bun + 2 alternative
 * din alte motoare). Fiecare intrare poarta spareMiB si reason (decizia 1.9).
 */
export function recommend(input: RecommendInput): Recommendation[] {
  const { hardware, engines, catalog } = input
  const budget = hardwareBudget(hardware)
  const running = new Set(engines.filter((e) => e.running).map((e) => e.id))

  const candidates: { engine: EngineId; model: CatalogModel; runningFirst: boolean; order: number }[] = []
  for (let i = 0; i < RECOMMEND_ORDER.length; i++) {
    const engine = RECOMMEND_ORDER[i]
    if (engine === 'basalt' && !isBasaltSupported(hardware)) continue
    if (engine === 'strata' && !isStrataSupported(hardware)) continue
    // vllm nu e niciodata in RECOMMEND_ORDER: nu se recomanda automat (plan §3)
    const models = catalog.filter((m) => m.engine === engine && fits(m, budget, hardware))
    if (models.length === 0) continue
    let best = models[0]
    for (const m of models) if (m.sizeBytes > best.sizeBytes) best = m
    candidates.push({ engine, model: best, runningFirst: running.has(engine), order: i })
  }

  candidates.sort((a, b) => {
    if (a.runningFirst !== b.runningFirst) return a.runningFirst ? -1 : 1
    return a.order - b.order
  })

  return candidates.slice(0, 3).map((c) => {
    const spareMiB = Math.max(0, budget.miB - requiredMiB(c.model, budget))
    return {
      engine: c.engine,
      model: c.model,
      fit: budget.fit,
      spareMiB,
      reason: `Fits in ${fmtGiB(budget.miB)} GiB ${budget.label} with ${fmtGiB(spareMiB)} GiB to spare - ${c.model.label} via ${c.engine}.`,
    }
  })
}