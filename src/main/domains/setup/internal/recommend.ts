/**
 * Row 17 (setup design §3 + decizia 1.9): recomandarea pura.
 * Bugetul, regulile de suport per motor si ordinea vin din plan; nimic din
 * acest modul nu face I/O, asa ca testele (S3) hranesc fixture-uri.
 *
 * Predicatele de suport (isStrataSupported etc.) stau aici pentru ca
 * recommend sa ramana pur; engines.ts (detectia) ii refoloseste.
 */
import type { CatalogModel, EngineId, EngineStatus, HardwareReport, Recommendation, TooLargeOption } from '../../../../shared/contracts/setup'
import { estimateSpeed } from './speedEstimate'

/** Motoarele caute de recommend, in ordinea planului §3 (strata > basalt > ollama > llamacpp). */
const RECOMMEND_ORDER: EngineId[] = ['strata', 'basalt', 'ollama', 'llamacpp']

/**
 * Row 71 (owner rule 2026-12-16): pe RTX 50 (Blackwell, compute 12.x) Basalt
 * e prima alegere, Strata a doua; pe orice alt hardware pastram ordinea §3.
 * Un motor nesuportat e sarit oricum mai jos (isBasaltSupported), deci pe un
 * Blackwell cu driver vechi ordinea basalt-first nu schimba nimic.
 */
function recommendOrderFor(hw: HardwareReport): EngineId[] {
  return isBlackwellNvidia(hw) ? ['basalt', 'strata', 'ollama', 'llamacpp'] : RECOMMEND_ORDER
}

/**
 * Row 71 (owner rule 2026-12-16): "NVIDIA RTX 50 series (Blackwell,
 * compute 12.x)". Aceeasi detectie ca in isBasaltSupported (compute cap cu
 * parti intregi 12), dar independenta de driver/glibc: ordinea se decide pe
 * tipul cardului, suportul de driver/glibc ramane la isBasaltSupported.
 */
export function isBlackwellNvidia(hw: HardwareReport): boolean {
  return hw.gpus.some((g) => {
    if (g.vendor !== 'nvidia') return false
    const cap = parseComputeCap(g.computeCap)
    return cap !== null && Math.floor(cap) === 12
  })
}

/**
 * Row 71 (owner rule 2026-12-16): "NVIDIA RTX 30 series". Numele produsului
 * din nvidia-smi ('NVIDIA GeForce RTX 3060'); un nume care nu se poate citi
 * nu prinde regula (fara nume nu afirmam seria cardului).
 */
const RTX_30_RE = /\bRTX\s*30\d{2}\b/

export function hasRtx30Series(hw: HardwareReport): boolean {
  return hw.gpus.some((g) => g.vendor === 'nvidia' && typeof g.name === 'string' && RTX_30_RE.test(g.name))
}

/**
 * Row 71 part 2: linia de 'why' de pe cardul recomandat, cu cuvintele
 * owner-ului din regula lui 2026-12-16. Fara regula aplicabila: undefined,
 * si UI-ul arata reason-ul existent (cat intra in buget).
 */
export function ownerRuleWhy(engine: EngineId, hw: HardwareReport): string | undefined {
  if (engine === 'strata' && hasRtx30Series(hw)) return 'Strata is the fastest engine for RTX 30 cards'
  if (engine === 'basalt' && isBlackwellNvidia(hw)) return 'Basalt is the first choice for RTX 50 (Blackwell) cards'
  return undefined
}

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
/**
 * Row 71 review: Strata families its Mac engine does not run. Strata's own
 * docs (docs/MODELS.md "Qwen3.6-35B-A3B": "It runs on NVIDIA and AMD cards;
 * the Intel Arc engine and the Mac engine do not run it"; terminal/setup.py
 * OWN_PATH_FAMILIES comment, Strata 0.2.30). Without this a 64 GB Apple
 * silicon Mac would be offered the qwen36 pack on its unified budget.
 */
const STRATA_FAMILIES_NOT_ON_MAC = new Set(['qwen36'])

/** The engine can run this catalog entry on this machine at all (size aside). */
function runsOn(model: CatalogModel, hw: HardwareReport): boolean {
  if (model.source.kind === 'strata' && hw.platform === 'darwin') return !STRATA_FAMILIES_NOT_ON_MAC.has(model.source.family)
  return true
}

/** The RAM a machine sold as "32 GB" reports is a little under 32768 MiB
    (firmware and integrated graphics reserve some: Linux typically shows
    31-31.8 GiB). Installed RAM counts as the nearest whole GiB step of 2
    above what the OS reports, within 6%, so such a PC still meets a
    32 GB requirement. Used only for the GPU path's system-RAM check. */
export function installedRamMiB(reportedMiB: number): number {
  const step = 2048
  const up = Math.ceil(reportedMiB / step) * step
  return up - reportedMiB <= up * 0.06 ? up : reportedMiB
}

function fits(model: CatalogModel, budget: Budget, hw: HardwareReport): boolean {
  if (!runsOn(model, hw)) return false
  if (budget.fit !== 'gpu') return model.minRamMiB <= budget.miB
  if (model.minVramMiB > budget.miB) return false
  return model.engine !== 'strata' || model.minRamMiB <= installedRamMiB(hw.totalRamMiB)
}

/**
 * Row 71 (owner rule 2026-12-16): "The model is chosen to fit the VRAM with
 * room for context". Pe buget de GPU castiga pack-ul cu cea mai mare
 * cerinta de VRAM documentata care inca intra in buget (pack-ul dimensionat
 * pe placa), nu descarcarea cea mai mare: altfel un pack care tine expertii
 * in RAM (Hy4-Flash, 62 GB) urca pe orice card cu destula RAM, in loc de
 * pack-ul potrivit VRAM-ului cardului. Pe buget unified/cpu pastram ordinea
 * veche (descarcarea cea mai mare care intra).
 */
function betterModel(a: CatalogModel, b: CatalogModel, budget: Budget): CatalogModel {
  if (budget.fit === 'gpu' && a.minVramMiB !== b.minVramMiB) return a.minVramMiB > b.minVramMiB ? a : b
  return a.sizeBytes > b.sizeBytes ? a : b
}

/**
 * Row 71 review (owner rule 2026-12-16: "RTX 30 -> Strata with a Qwen model
 * sized to the VRAM"; "32 GB on a 5090 -> the larger Qwen/Inkling pack Basalt
 * or Strata ship"): on an RTX 30 or RTX 50 card the Strata and Basalt picks
 * are a Qwen pack whenever one fits; only when none fits does the pick fall
 * back to the other packs of that engine (Inkling on a 3060 with 16 GB RAM,
 * where Strata's Qwen3.6 pack needs 32 GB). Ollama and llama.cpp, and every
 * other machine, keep the current rules.
 */
function preferQwen(engine: EngineId, hw: HardwareReport): boolean {
  if (engine !== 'strata' && engine !== 'basalt') return false
  return hasRtx30Series(hw) || isBlackwellNvidia(hw)
}

const QWEN_LABEL_RE = /^Qwen/i

function qwenFirst(models: CatalogModel[]): CatalogModel[] {
  const qwen = models.filter((m) => QWEN_LABEL_RE.test(m.label))
  return qwen.length > 0 ? qwen : models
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
 * Row 71 part 2: cate(cat) model din catalog NU intra in buget, per motor
 * suportat. Pur, cu aceleasi reguli de fit ca recommend (fits +
 * hardwareBudget), deci cele doua nu se pot contrazice.
 */
function missMiB(model: CatalogModel, budget: Budget, hw: HardwareReport): number {
  const vramMiss = budget.fit === 'gpu' ? Math.max(0, model.minVramMiB - budget.miB) : 0
  const ramBase = budget.fit === 'gpu' ? installedRamMiB(hw.totalRamMiB) : budget.miB
  const ramMiss = Math.max(0, model.minRamMiB - ramBase)
  return vramMiss + ramMiss
}

function tooLargeReason(model: CatalogModel, budget: Budget, hw: HardwareReport): string {
  const parts: string[] = []
  if (budget.fit === 'gpu') {
    const vramMiss = model.minVramMiB - budget.miB
    if (vramMiss > 0) parts.push(`needs ${fmtGiB(model.minVramMiB)} GiB ${budget.label}, this card has ${fmtGiB(budget.miB)} GiB ${budget.label}`)
  }
  const ramBase = budget.fit === 'gpu' ? installedRamMiB(hw.totalRamMiB) : budget.miB
  const ramMiss = model.minRamMiB - ramBase
  if (ramMiss > 0) parts.push(`needs ${fmtGiB(model.minRamMiB)} GiB RAM, this machine has ${fmtGiB(ramBase)} GiB RAM`)
  return parts.length ? `Too large: ${parts.join(' and ')}.` : 'Too large for this machine.'
}

export function tooLargeOptions(input: { hardware: HardwareReport; catalog: CatalogModel[] }): TooLargeOption[] {
  const { hardware, catalog } = input
  const budget = hardwareBudget(hardware)
  const out: TooLargeOption[] = []
  for (const engine of RECOMMEND_ORDER) {
    if (engine === 'basalt' && !isBasaltSupported(hardware)) continue
    if (engine === 'strata' && !isStrataSupported(hardware)) continue
    // vllm niciodata (plan §3), ca in recommend
    const models = catalog.filter((m) => m.engine === engine && runsOn(m, hardware) && missMiB(m, budget, hardware) > 0)
    if (models.length === 0) continue
    // cel mai aproape de incapere: cea mai mica lipsa de buget
    let best = models[0]
    for (const m of models) if (missMiB(m, budget, hardware) < missMiB(best, budget, hardware)) best = m
    // row 73 review: no speed figure here. The model does not fit this
    // machine, so a benchmark of the same card (taken with enough VRAM/RAM)
    // has no basis for what this machine would do.
    out.push({ engine, model: best, reason: tooLargeReason(best, budget, hardware) })
  }
  return out
}

/**
 * §3: modelul din catalog care intra in buget, per motor suportat (pe buget
 * de GPU: cel dimensionat pe VRAM, row 71 / owner rule 2026-12-16; altfel
 * cel mai mare); ordinea: un motor deja pornit cu model care intra >
 * reglementarea din recommendOrderFor (row 71: basalt-first pe Blackwell,
 * altfel strata > basalt > ollama > llamacpp); vllm niciodata; cel mult 3
 * (cel mai bun + 2 alternative din alte motoare). Fiecare intrare poarta
 * spareMiB si reason (decizia 1.9) + why cand o regula a owner-ului se
 * aplica (row 71).
 */
export function recommend(input: RecommendInput): Recommendation[] {
  const { hardware, engines, catalog } = input
  const budget = hardwareBudget(hardware)
  const running = new Set(engines.filter((e) => e.running).map((e) => e.id))

  const order = recommendOrderFor(hardware)
  const candidates: { engine: EngineId; model: CatalogModel; runningFirst: boolean; order: number }[] = []
  for (let i = 0; i < order.length; i++) {
    const engine = order[i]
    if (engine === 'basalt' && !isBasaltSupported(hardware)) continue
    if (engine === 'strata' && !isStrataSupported(hardware)) continue
    // vllm nu e niciodata in ordinea de mai sus: nu se recomanda automat (plan §3)
    const fitting = catalog.filter((m) => m.engine === engine && fits(m, budget, hardware))
    if (fitting.length === 0) continue
    const models = preferQwen(engine, hardware) ? qwenFirst(fitting) : fitting
    let best = models[0]
    for (const m of models) best = betterModel(best, m, budget)
    candidates.push({ engine, model: best, runningFirst: running.has(engine), order: i })
  }

  candidates.sort((a, b) => {
    if (a.runningFirst !== b.runningFirst) return a.runningFirst ? -1 : 1
    return a.order - b.order
  })

  return candidates.slice(0, 3).map((c) => {
    const spareMiB = Math.max(0, budget.miB - requiredMiB(c.model, budget))
    const why = ownerRuleWhy(c.engine, hardware)
    // row 73: the 'about X-Y tok/s' figure when the sourced table has a basis
    // for this machine, engine and model; absent when it has none (the card
    // and the 'Other options' rows then show no speed)
    const speed = estimateSpeed(hardware, c.engine, c.model)
    return {
      engine: c.engine,
      model: c.model,
      fit: budget.fit,
      spareMiB,
      reason: `Fits in ${fmtGiB(budget.miB)} GiB ${budget.label} with ${fmtGiB(spareMiB)} GiB to spare - ${c.model.label} via ${c.engine}.`,
      ...(why ? { why } : {}),
      ...(speed ? { speed } : {}),
    }
  })
}

/**
 * Row 84 part 2: the fit verdict of one catalog-shaped model on this
 * machine, decided by the SAME rules recommend() uses (hardwareBudget +
 * fits + tooLargeReason), exposed for the model search rows so the two can
 * never disagree. needsMiB is the budget the model is measured against
 * (VRAM on a GPU budget, else RAM); the reason is the plain-words sentence
 * the rows carry.
 */
export interface ModelFit {
  fits: 'fits' | 'too-large'
  needsMiB: number
  reason: string
  /** false when the engine does not run this model on this machine at all
      (runsOn, e.g. the Strata qwen36 pack on a Mac), size aside */
  runs: boolean
}

export function evaluateFit(model: CatalogModel, hw: HardwareReport): ModelFit {
  const budget = hardwareBudget(hw)
  const needsMiB = requiredMiB(model, budget)
  if (!runsOn(model, hw)) {
    return { fits: 'too-large', needsMiB, runs: false, reason: 'Not available on this machine: its engine does not run this model here.' }
  }
  if (fits(model, budget, hw)) {
    const spareMiB = Math.max(0, budget.miB - needsMiB)
    return { fits: 'fits', needsMiB, runs: true, reason: `Fits in ${fmtGiB(budget.miB)} GiB ${budget.label} with ${fmtGiB(spareMiB)} GiB to spare.` }
  }
  return { fits: 'too-large', needsMiB, runs: true, reason: tooLargeReason(model, budget, hw) }
}

/** Row 82 part 3: why a catalog model does not fit this machine (the same
 *  rule and words as the 'Too large' list), or null when it fits. Used by
 *  Optimize on the model an engine serves now. */
export function modelTooLargeReason(model: CatalogModel, hw: HardwareReport): string | null {
  const budget = hardwareBudget(hw)
  if (missMiB(model, budget, hw) <= 0) return null
  return tooLargeReason(model, budget, hw)
}
