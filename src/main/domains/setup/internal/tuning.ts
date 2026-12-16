import type { CatalogModel, EngineId, EngineTuningPreview, HardwareReport, TuningField } from '../../../../shared/contracts/setup'
import { OLLAMA_AUTO_CONTEXT_CAP } from '../../../../shared/modelConfig'
import { hardwareBudget } from './recommend'

/**
 * Row 70 (partea 1): tuning-ul de lansare condus de hardware pentru motoarele
 * de instalare. Modul PUR (fara fs, fara retea, fara electron): managerul da
 * raportul de hardware (probeHardware: model GPU + VRAM, RAM, thread-uri CPU,
 * platforma) si modelul de catalog, iar builderii din engineCommands.ts
 * transforma rezultatul in argv/env.
 *
 * Fiecare flag si fiecare env var emis de aici este verificat in documentatia
 * motorului sau, citat la locul emiterii (engineCommands.ts) sau mai jos.
 * Sursele au fost citite in 2026-12-16:
 * - llama.cpp: tools/server/README.md (ggml-org/llama.cpp), liniile citate in
 *   comment-urile de mai jos si in engineCommands.ts;
 * - Ollama: docs/faq.mdx (ollama/ollama main, sections "How can I specify
 *   the context window size?", "How can I enable Flash Attention?", "How can
 *   I set the quantization type for the K/V cache?") + envconfig/config.go;
 * - Strata: Niko1221/Strata 0.2.30 docs/TERMINAL_LAUNCH.md ("Flags" table),
 *   docs/DETAILS.md, docs/MODELS.md si the Strata README +
 *   source/STRATA-FLASHNEXT-CODER.ro.md (deploy-ul owner-ului);
 * - Basalt: jesdga95/basalt docs/configuration/index.md (tabelele "Context
 *   and KV cache" si "Drafting") + basalt_config.schema.json.
 * Review 2026-12-16: fiecare flag/env var de mai jos a fost recitit in sursa
 * de mai sus (fisierele descarcate in aceeasi zi).
 */

/**
 * Pragurile de context pe care purr le poate cere (puteri ale lui 2 din
 * 2048). Alegerea se face din memoria ramasa dupa greutate (row 70: "context
 * size from the VRAM left after the weights"), plafonata de contextul maxim
 * al modelului.
 */
export const CONTEXT_STEPS = [2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144] as const

/**
 * Estimarea KV cache: 64 KiB per token, f16. ESTIMARE PROPRIE PURR (nu un
 * numar al vreunui motor): marimea KV per token depinde de nr. de straturi si
 * de capetele KV ale modelului, pe care purr nu le cunoaste fara sa incarce
 * modelul; 64 KiB/token este ordinul de marime f16 pentru modelele GQA din
 * catalog (un model cu 28 de straturi, 4 capete KV si dim. 128 are
 * 2 * 28 * 4 * 128 * 2 bytes = 56 KiB per token). Docs motoarelor ofera
 * byte-per-cell doar per model (Basalt index.md:142), deci nu pot fi
 * generalizate; estimarea e consemnata in REPORT ca decizie de owner.
 */
const KV_MIB_PER_TOKEN = 0.0625

export interface TunedContext {
  /** contextul (in tokeni) cu care se lanseaza motorul; 0 = fara model, se
   *  lasa default-ul motorului (llama.cpp: -c 0 = "loaded from model",
   *  tools/server/README.md:50; Ollama: default 4096, faq.md:60) */
  context: number
  /** plafonul: contextul maxim al modelului (maxContext ?? context) */
  cap: number
  /** MiB ramasi pentru KV dupa greutate (buget hardware - minVram/minRam) */
  leftMiB: number
  /** true cand limita a fost memoria (affordable < plafonul modelului) */
  memoryBound: boolean
}

/**
 * Contextul tunat: cat memoria dupa greutate poate tine (estimarea KV de
 * mai sus), plafonat de contextul maxim al modelului. Fara model nu se
 * tuneaza contextul (0 = default-ul motorului).
 */
export function tuneContext(hw: HardwareReport, model: CatalogModel | null, capOverride?: number): TunedContext {
  if (!model) return { context: 0, cap: 0, leftMiB: 0, memoryBound: false }
  const budget = hardwareBudget(hw)
  // Greutatea in buget: pe GPU cate VRAM (minVramMiB), pe CPU/unified cate
  // RAM (minRamMiB), exact ca fits() din recommend.ts (gpu -> minVramMiB,
  // restul bugetelor -> minRamMiB)
  const weightsMiB = budget.fit === 'gpu' ? model.minVramMiB : model.minRamMiB
  const leftMiB = Math.max(0, budget.miB - weightsMiB)
  const affordable = Math.floor(leftMiB / KV_MIB_PER_TOKEN)
  const cap = capOverride ?? model.maxContext ?? model.context
  let context: number = CONTEXT_STEPS[0]
  for (const step of CONTEXT_STEPS) {
    if (step <= affordable && step <= cap) context = step
  }
  return { context, cap, leftMiB, memoryBound: affordable < cap }
}

/* ================= llama.cpp ================= */

/**
 * Flag-urile emitere: tools/server/README.md (citit 2026-12-16):
 * - `-t, --threads N` (:38);
 * - `-c, --ctx-size N` (:50, default 0 = loaded from model);
 * - `-fa, --flash-attn [on|off|auto]` (:56, default auto);
 * - `-ngl, --gpu-layers, --n-gpu-layers N` (:85, numar exact / 'auto' / 'all',
 *   default auto);
 * - `--spec-type` (:287, lista care include ngram-mod si draft-mtp, default
 *   none); `--spec-draft-model, -md` (:286) - un model draft pe care purr nu
 *   il livreaza, deci draft-mtp NU se activeaza niciodata; ngram-mod nu
 *   cere fisiere extra, deci e singura varianta sigura, si doar cand modelul
 *   si build-ul il suportă (CatalogModel.supportsSpec, row 70).
 */
export interface LlamaCppTuning {
  /** -ngl: 'all' cand modelul incape in bugetul GPU, altfel absent (auto) */
  ngl?: string
  /** -fa: 'on' cand modelul incape in bugetul GPU, altfel absent (auto) */
  flashAttn?: string
  /** -t: doar la override. hw.cpuCores e numarul de procesoare LOGICE
   *  (os.cpus()), iar pe un CPU cu SMT atatea thread-uri de generare sunt mai
   *  lente decat alegerea motorului (default -1, README.md:38); fara un numar
   *  de nuclee fizice purr lasa default-ul (review row 70). */
  threads?: number
  /** -c: contextul tensionat (tokeni); 0 = default-ul motorului */
  context: number
  /** --spec-type, doar cand modelul + build-ul suportă speculatia */
  specType?: string
}

export function tuneLlamaCpp(hw: HardwareReport, model: CatalogModel | null, overrides: Record<string, string>): LlamaCppTuning {
  const budget = hardwareBudget(hw)
  // -ngl all doar cand modelul incape in buget (ca fits() din recommend.ts):
  // pe GPU dupa VRAM, pe Apple silicon unified dupa RAM (aceeasi memorie,
  // llama.cpp foloseste Metal); tools/server/README.md:85 (-ngl N|'auto'|'all')
  const fits = model !== null && (
    (budget.fit === 'gpu' && model.minVramMiB <= budget.miB)
    || (budget.fit === 'unified' && model.minRamMiB <= budget.miB)
  )
  const ctx = tuneContext(hw, model)
  const tuning: LlamaCppTuning = {
    ...(fits ? { ngl: 'all', flashAttn: 'on' } : {}),
    context: ctx.context,
    ...(model?.supportsSpec === true ? { specType: 'ngram-mod' } : {}),
  }
  // overrides (normalizeTuningOverrides i-a validat deja; aici aparare in plus)
  const ngl = overrides['ngl']
  if (ngl === 'all' || ngl === 'auto' || (/^[0-9]+$/.test(ngl) && Number(ngl) <= 999)) tuning.ngl = ngl
  const fa = overrides['flashAttn']
  if (fa === 'on' || fa === 'off' || fa === 'auto') tuning.flashAttn = fa
  const context = overrides['context']
  if (/^[0-9]+$/.test(context) && Number(context) > 0) tuning.context = Number(context)
  const threads = overrides['threads']
  if (/^[0-9]+$/.test(threads) && Number(threads) > 0) tuning.threads = Number(threads)
  // speculatia se poate OPRI de utilizator, dar nu se poate porna pe un model
  // care nu o suportă (row 70: "only where the model and the build support it")
  if (overrides['spec'] === 'off') tuning.specType = undefined
  return tuning
}

/* ================= Ollama ================= */

/**
 * Env vars emise, din ollama/ollama docs/faq.mdx (recitit la review,
 * 2026-12-16) si envconfig/config.go:
 * - contextul: "By default, Ollama uses a context window size of 4096 tokens.
 *   This can be overridden with the `OLLAMA_CONTEXT_LENGTH` environment
 *   variable" (sectiunea "How can I specify the context window size?");
 *   envconfig: "Context length to use unless otherwise specified";
 * - flash attention: "To force Flash Attention on, set
 *   `OLLAMA_FLASH_ATTENTION=1` ... To disable it, set
 *   `OLLAMA_FLASH_ATTENTION=0`" (sectiunea "How can I enable Flash
 *   Attention?");
 * - KV cache: "The K/V context cache can be quantized ... when Flash
 *   Attention is enabled", `OLLAMA_KV_CACHE_TYPE` f16 (default) / q8_0
 *   ("recommended if not using f16") / q4_0 (sectiunea "How can I set the
 *   quantization type for the K/V cache?"). Fara FA cuantizarea nu se aplica,
 *   deci cu FA oprit purr nu trimite tipul.
 *
 * num_ctx (review row 70): purr trimite num_ctx la FIECARE cerere Ollama
 * (row 56 part 8, shared/modelConfig.ts ollamaContextWindow), iar num_ctx-ul
 * din cerere bate OLLAMA_CONTEXT_LENGTH ("unless otherwise specified").
 * Contextul tunat ajunge deci in cererile purr ca override-ul per model
 * (managerul il scrie in modelConfigs cand memoria e limita), plafonat aici
 * la OLLAMA_AUTO_CONTEXT_CAP, plafonul auto al row 56, si la cerere de
 * maximul raportat de /api/show. Contextul de catalog (8192) NU e maximul
 * modelului Ollama, deci nu e folosit ca plafon.
 *
 * Decizie: FA + KV q8_0 doar cand hardware-ul are buget GPU; pe CPU raman
 * default-urile lui Ollama (FA automat, KV f16).
 */
export interface OllamaTuning {
  env: Record<string, string>
  contextLength: number | undefined
  /** true cand contextul e limitat de memorie (sub plafonul auto) sau ales
   *  explicit de utilizator: atunci managerul il scrie ca num_ctx */
  contextBound: boolean
  /** '1' = fortat on; '0' = fortat off (doar cand utilizatorul a ales off);
   *  undefined = default-ul motorului (nu se trimite nimic) */
  flashAttention: string | undefined
  kvCacheType: string | undefined
}

const OLLAMA_KV_TYPES = ['f16', 'q8_0', 'q4_0'] as const

export function tuneOllama(hw: HardwareReport, model: CatalogModel | null, overrides: Record<string, string>): OllamaTuning {
  const budget = hardwareBudget(hw)
  const ctx = tuneContext(hw, model, OLLAMA_AUTO_CONTEXT_CAP)
  const fitsGpu = budget.fit === 'gpu'
  // un override explicit al utilizatorului (on/off/auto din UI) are
  // intotdeauna prioritate; fara override: '1' pe GPU, nimic pe CPU
  const faOverride = overrides['flashAttention']
  const flashAttention = faOverride === 'on' ? '1' : faOverride === 'off' ? '0' : faOverride === 'auto' ? undefined : fitsGpu ? '1' : undefined
  const tuning: OllamaTuning = {
    env: {},
    contextLength: ctx.context > 0 ? ctx.context : undefined,
    contextBound: ctx.context > 0 && ctx.memoryBound,
    flashAttention,
    kvCacheType: fitsGpu ? 'q8_0' : undefined,
  }
  const contextLength = overrides['contextLength']
  if (/^[0-9]+$/.test(contextLength) && Number(contextLength) > 0) {
    tuning.contextLength = Number(contextLength)
    tuning.contextBound = true
  }
  const kv = overrides['kvCacheType']
  if (typeof kv === 'string' && (OLLAMA_KV_TYPES as readonly string[]).includes(kv)) tuning.kvCacheType = kv
  // cuantizarea KV cere FA activ (faq); cu FA oprit tipul nu se trimite
  if (tuning.flashAttention === '0') tuning.kvCacheType = undefined
  if (tuning.contextLength !== undefined) tuning.env['OLLAMA_CONTEXT_LENGTH'] = String(tuning.contextLength)
  if (tuning.flashAttention !== undefined) tuning.env['OLLAMA_FLASH_ATTENTION'] = tuning.flashAttention
  if (tuning.kvCacheType !== undefined && tuning.kvCacheType !== 'f16') tuning.env['OLLAMA_KV_CACHE_TYPE'] = tuning.kvCacheType
  return tuning
}

/* ================= Strata ================= */

/**
 * Drafter-ele documentate per familie (Niko1221/Strata 0.2.30 docs/MODELS.md,
 * recitit la review 2026-12-16):
 * - Inkling-2-Mini: "Every Inkling-2-Mini build drafts with DFlash 2 and
 *   nothing else" -> niciun spec MTP pentru familie;
 * - Hy4-Flash: "It includes the built-in DFly2 drafter" -> la fel.
 *
 * MTP (`--spec N`, adancimea draft-ului: DETAILS.md "`--spec N`, `--spec-min-p
 * P` | Draft depth ... Setup's default is `--spec 4 --spec-min-p 0.5`"):
 * prin `strata launch` se da cu `--set KEY=VALUE` (TERMINAL_LAUNCH.md, Flags:
 * "An advanced engine setting ... (repeatable)"; "`--set spec=3` reach the
 * engine as given"). Recomandarea documentata peste default-ul 4 exista doar
 * pentru Qwen3.8-Flash-Next (familiile `qwen` si `coder`, MODELS.md) pe
 * RTX 5090 32 GB: deploy-ul owner-ului ruleaza `--spec 5` dupa un sweep MTP
 * 3-7 (the Strata README:217 "MTP 5 (`--spec 5`)",
 * source/STRATA-FLASHNEXT-CODER.ro.md:23 argumentele motorului, Coder la fel,
 * si :125). Deci MTP 5 doar pentru aceste familii pe o placa de cel putin
 * 32 GB; in rest purr nu trimite spec (default-ul Strata, 4, si politica Auto
 * raman). Familiile Qwen3.6 / Qwen4 au alte default-uri (QWEN4_35B.md: `--spec
 * 3` al Control-ului) si nu primesc spec de la purr.
 */
const STRATA_FAMILY_DRAFTER: Record<string, string> = {
  'inkling-2-mini': 'DFlash 2 (the only drafter this family has)',
  'hy4-flash': 'DFly2 (built in)',
}

/** familiile Qwen3.8-Flash-Next cu MTP 5 masurat (vezi mai sus) */
const STRATA_MTP5_FAMILIES = ['qwen', 'coder']
const STRATA_MTP5_MIN_VRAM_MIB = 32 * 1024 - 1024 // o placa "32 GB" raporteaza ~32 GiB minus rezerva

/** Flag-urile emitere: Niko1221/Strata docs/TERMINAL_LAUNCH.md, tabelul de
 *  flags (citit 2026-12-16): `--context SIZE` (32k/64k/128k/256k sau un
 *  numar), `--kv FORMAT` (int8 default / q4_0 / k8v4 / fp16), `--mtp on|off`
 *  (default on), `--drafting auto|mtp|dflash2|off`, `--set KEY=VALUE`
 *  (repetabil). Default-urile motorului nu se trimit: purr le lasa pe cele
 *  din docs (int8, auto, on). */
export interface StrataTuning {
  /** --set spec=N, doar cand documentatia familiei o cere (Qwen) */
  spec?: number
  /** --context SIZE (ex. '64k'), doar la override */
  context?: string
  /** --kv FORMAT, doar la override */
  kv?: string
  /** --drafting, doar la override */
  drafting?: string
  /** --mtp, doar la override */
  mtp?: string
  /** note documentation pentru linia tunata (drafter-ul familiei) */
  drafterNote?: string
}

const STRATA_KV_FORMATS = ['int8', 'q4_0', 'k8v4', 'fp16'] as const
const STRATA_DRAFTINGS = ['auto', 'mtp', 'dflash2', 'off'] as const
const STRATA_MTP_VALUES = ['on', 'off'] as const

export function tuneStrata(
  hw: HardwareReport,
  family: string | null,
  model: CatalogModel | null,
  overrides: Record<string, string>,
): StrataTuning {
  void model
  const tuning: StrataTuning = {}
  const fam = family?.toLowerCase() ?? null
  const budget = hardwareBudget(hw)
  if (fam && STRATA_MTP5_FAMILIES.includes(fam) && budget.fit === 'gpu' && budget.miB >= STRATA_MTP5_MIN_VRAM_MIB) tuning.spec = 5
  else if (fam && STRATA_FAMILY_DRAFTER[fam]) tuning.drafterNote = STRATA_FAMILY_DRAFTER[fam]
  const spec = overrides['spec']
  if (/^[0-9]+$/.test(spec) && Number(spec) > 0 && Number(spec) <= 64) tuning.spec = Number(spec)
  const context = overrides['context']
  if (/^[1-9][0-9]{0,6}k?$/i.test(context)) tuning.context = context.toLowerCase()
  const kv = overrides['kv']
  if ((STRATA_KV_FORMATS as readonly string[]).includes(kv)) tuning.kv = kv
  const drafting = overrides['drafting']
  if ((STRATA_DRAFTINGS as readonly string[]).includes(drafting)) tuning.drafting = drafting
  const mtp = overrides['mtp']
  if ((STRATA_MTP_VALUES as readonly string[]).includes(mtp)) tuning.mtp = mtp
  return tuning
}

/* ================= Basalt ================= */

/**
 * Kv-ul recomandat per model, din jesdga95/basalt docs/configuration/index.md:142
 * (citit 2026-12-16), tabelul `kv`:
 * - Qwen4-35B-A3B: "int8 halves VRAM (recommended for Qwen4-35B-A3B ...)"
 *   -> int8;
 * - Qwen3.8-27B: "int8 takes about half of fp16's memory per position"
 *   -> int8;
 * - Gemma 4: accepta DOAR fp16/fp8 (default fp16) si "A model refuses
 *   another model's values" -> fp16. kv int8 (default-ul vechi din
 *   buildBasaltConfig) AR FI REFUZAT de pack-urile Gemma din catalog: row 70
 *   corecta acest bug.
 * Familiile se recunosc din prefixul id-ului de catalog (basalt-gemma-4-*,
 * basalt-qwen4-35b-*, basalt-qwen3.8-27b-*).
 *
 * `spec` (drafting): index.md:192 arata default-urile per motor (8 MTP, 16
 * Qwen3.8-27B, 8 Inkling 2 Mini, altfel 0) - motorul ii are deja, purr nu il
 * suprascrie. `max-context`: index.md:141, default 8192; purr il ia din
 * tuning (memoria dupa greutate, plafonat de contextul modelului).
 */
export interface BasaltTuning {
  kv: string
  maxContext: number
  gpu: number
}

function basaltKvAccepted(modelId: string | null): readonly string[] {
  if (modelId) {
    if (modelId.startsWith('basalt-gemma-4')) return ['fp16', 'fp8']
    if (modelId.startsWith('basalt-qwen4-35b')) return ['fp16', 'int8', 'nvfp4', 'k8v4', 'k8v5']
    if (modelId.startsWith('basalt-qwen3.8-27b')) return ['fp16', 'int8', 'nvfp4', 'k8v5']
  }
  // familii necunoscute: fp16 e acceptat de toate familiile documentate mai
  // sus (si e default-ul majoritatii); celelalte valori pot fi refuzate
  return ['fp16']
}

/** toate valorile `kv` din tabelul index.md (toate familiile) */
const BASALT_KV_ALL = ['fp16', 'int8', 'nvfp4', 'k8v4', 'k8v5', 'fp8', 'f32'] as const

export function basaltKvFor(model: CatalogModel | null): string {
  if (model?.id.startsWith('basalt-qwen4-35b')) return 'int8'
  if (model?.id.startsWith('basalt-qwen3.8-27b')) return 'int8'
  return 'fp16'
}

export function tuneBasalt(hw: HardwareReport, model: CatalogModel | null, overrides: Record<string, string>): BasaltTuning {
  const ctx = tuneContext(hw, model)
  const tuning: BasaltTuning = {
    kv: basaltKvFor(model),
    maxContext: model ? (ctx.context > 0 ? ctx.context : model.context) : 8192,
    gpu: 0,
  }
  const kv = overrides['kv']
  if ((basaltKvAccepted(model?.id ?? null) as readonly string[]).includes(kv)) tuning.kv = kv
  const maxContext = overrides['maxContext']
  if (/^[0-9]+$/.test(maxContext) && Number(maxContext) > 0) tuning.maxContext = Number(maxContext)
  const gpu = overrides['gpu']
  if (/^[0-9]+$/.test(gpu) && Number(gpu) <= 63) tuning.gpu = Number(gpu)
  return tuning
}

/* ================= forma afisata (linia + campurile din Advanced) ================= */

/** '64k' / '1.5k' / '512': contextul formatat pentru o linie simple. */
export function formatContext(tokens: number): string {
  if (tokens < 1024) return String(tokens)
  const k = tokens / 1024
  return `${Number.isInteger(k) ? k : k.toFixed(1)}k`
}

function formatGiB(mib: number): string {
  const gb = mib / 1024
  return Number.isInteger(gb) ? String(gb) : gb.toFixed(1)
}

/** "RTX 5090, 32 GB" / "64 GB unified memory" / "16 GB RAM" (linia row 70). */
function targetPhrase(hw: HardwareReport): string {
  const budget = hardwareBudget(hw)
  const gpus = hw.gpus.filter((g) => (g.vendor === 'nvidia' || g.vendor === 'amd') && g.vramMiB > 0)
  let largest: (typeof gpus)[number] | null = null
  for (const g of gpus) if (!largest || g.vramMiB > largest.vramMiB) largest = g
  if (largest) return `${largest.name}, ${formatGiB(largest.vramMiB)} GB`
  if (budget.fit === 'unified') return `${formatGiB(hw.unifiedMiB ?? hw.totalRamMiB)} GB unified memory`
  return `${formatGiB(hw.totalRamMiB)} GB RAM`
}

export function tuningSummaryLine(engine: EngineId, hw: HardwareReport, parts: string[]): string {
  const target = targetPhrase(hw)
  if (parts.length === 0) return `${engine}: engine defaults (nothing tuned)`
  return `Tuned for ${target}: ${parts.join(', ')}`
}

function fitWord(hw: HardwareReport): string {
  const fit = hardwareBudget(hw).fit
  return fit === 'gpu' ? 'GPU' : fit === 'unified' ? 'unified memory' : 'CPU'
}

/**
 * Preview-ul complet (linia + campurile) pentru panoul 'Advanced'. Pur:
 * hardware + model + overrides intră, EngineTuningPreview iese.
 */
export function tuningPreviewFor(
  engine: EngineId,
  hw: HardwareReport,
  model: CatalogModel | null,
  overrides: Record<string, string>,
): EngineTuningPreview {
  const fields: TuningField[] = []
  let line: string
  switch (engine) {
    case 'llamacpp': {
      const t = tuneLlamaCpp(hw, model, overrides)
      const fit = hardwareBudget(hw).fit
      const parts = [
        t.ngl === 'all' ? 'full GPU' : fit === 'cpu' ? 'CPU' : t.ngl === undefined || t.ngl === 'auto' ? 'partial GPU (auto)' : `${t.ngl} GPU layers`,
        ...(t.context > 0 ? [`${formatContext(t.context)} context`] : []),
        ...(t.threads !== undefined ? [`${t.threads} threads`] : []),
        ...(t.flashAttn === 'on' ? ['flash attention'] : []),
        ...(t.specType ? [`speculation (${t.specType})`] : []),
      ]
      line = tuningSummaryLine(engine, hw, parts)
      fields.push(
        { key: 'ngl', label: 'GPU layers (-ngl)', value: t.ngl ?? 'auto', options: ['all', 'auto'] },
        { key: 'flashAttn', label: 'Flash attention (-fa)', value: t.flashAttn ?? 'auto', options: ['on', 'off', 'auto'] },
        { key: 'context', label: 'Context size (-c)', value: String(t.context) },
        { key: 'threads', label: 'CPU threads (-t, empty = engine default)', value: t.threads !== undefined ? String(t.threads) : '' },
      )
      if (model?.supportsSpec === true) {
        fields.push({ key: 'spec', label: 'Speculative decoding (--spec-type ngram-mod)', value: t.specType ? 'on' : 'off', options: ['on', 'off'] })
      }
      break
    }
    case 'ollama': {
      const t = tuneOllama(hw, model, overrides)
      const parts = [
        fitWord(hw),
        ...(t.contextLength !== undefined ? [`${formatContext(t.contextLength)} context`] : []),
        ...(t.flashAttention === '1' ? ['flash attention'] : []),
        ...(t.kvCacheType !== undefined && t.kvCacheType !== 'f16' ? [`${t.kvCacheType} KV cache`] : []),
      ]
      line = tuningSummaryLine(engine, hw, parts)
      fields.push(
        { key: 'contextLength', label: 'Context length (num_ctx, OLLAMA_CONTEXT_LENGTH)', value: String(t.contextLength ?? 4096) },
        { key: 'flashAttention', label: 'Flash attention (OLLAMA_FLASH_ATTENTION)', value: t.flashAttention === '1' ? 'on' : t.flashAttention === '0' ? 'off' : 'auto', options: ['on', 'off', 'auto'] },
        { key: 'kvCacheType', label: 'KV cache (OLLAMA_KV_CACHE_TYPE)', value: t.kvCacheType ?? 'f16', options: [...OLLAMA_KV_TYPES] },
      )
      break
    }
    case 'strata': {
      const family = model?.source.kind === 'strata' ? model.source.family : null
      const t = tuneStrata(hw, family, model, overrides)
      const parts = [
        fitWord(hw),
        ...(t.spec !== undefined ? [`MTP ${t.spec}`] : []),
        ...(t.drafterNote ? [`drafter: ${t.drafterNote}`] : []),
        ...(t.spec === undefined && !t.drafterNote ? ['Strata default settings'] : []),
        ...(t.context ? [`${t.context} context`] : []),
      ]
      line = tuningSummaryLine(engine, hw, parts)
      fields.push(
        { key: 'spec', label: 'MTP spec (Strata --set spec=N)', value: t.spec !== undefined ? String(t.spec) : '' },
        { key: 'context', label: 'Context (--context, e.g. 64k)', value: t.context ?? '' },
        { key: 'kv', label: 'KV cache (--kv)', value: t.kv ?? 'int8', options: [...STRATA_KV_FORMATS] },
        { key: 'drafting', label: 'Drafter (--drafting)', value: t.drafting ?? 'auto', options: [...STRATA_DRAFTINGS] },
        { key: 'mtp', label: 'MTP layer (--mtp)', value: t.mtp ?? 'on', options: [...STRATA_MTP_VALUES] },
      )
      break
    }
    case 'basalt': {
      const t = tuneBasalt(hw, model, overrides)
      const parts = [fitWord(hw), `${formatContext(t.maxContext)} context`, `${t.kv} KV cache`]
      line = tuningSummaryLine(engine, hw, parts)
      fields.push(
        { key: 'kv', label: 'KV cache (kv)', value: t.kv, options: [...basaltKvAccepted(model?.id ?? null)] },
        { key: 'maxContext', label: 'Max context (max-context)', value: String(t.maxContext) },
        { key: 'gpu', label: 'GPU index (gpu)', value: String(t.gpu) },
      )
      break
    }
    case 'vllm': {
      // vLLM ruleaza un repository Hugging Face dat de utilizator (row 20);
      // purr nu il tuneaza niciodata (nu e recomandat, §0.6)
      line = 'No tuning: vLLM runs the Hugging Face repository you give it'
      break
    }
  }
  return { engine, modelId: model?.id ?? null, line, fields, overridden: Object.keys(overrides).length > 0 }
}

/* ================= validarea overrides-urilor (poarta de granita) ================= */

/**
 * Normalizarea la scriere: doar cheile documentate ale motorului, cu valori
 * valide, sunt pastrate; restul se ignora (un payload IPC rau nu poarta in
 * tuning.json). `model` (cand il are managerul) restrictioneaza kv-ul Basalt
 * la valorile acceptate de familia lui (index.md:142: "A model refuses
 * another model's values").
 */
export function normalizeTuningOverrides(
  engine: EngineId,
  raw: Record<string, unknown>,
  model?: CatalogModel | null,
): Record<string, string> {
  const out: Record<string, string> = {}
  const positiveInt = (v: unknown, max: number): string | null => {
    if (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max) return String(v)
    if (typeof v === 'string' && /^[0-9]+$/.test(v.trim())) {
      const n = Number(v.trim())
      if (n > 0 && n <= max) return String(n)
    }
    return null
  }
  const nonNegativeInt = (v: unknown, max: number): string | null => {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max) return String(v)
    if (typeof v === 'string' && /^[0-9]+$/.test(v.trim())) {
      const n = Number(v.trim())
      if (n >= 0 && n <= max) return String(n)
    }
    return null
  }
  const oneOf = (v: unknown, list: readonly string[]): string | null =>
    typeof v === 'string' && (list as readonly string[]).includes(v) ? v : null
  switch (engine) {
    case 'llamacpp': {
      const ngl = raw['ngl']
      if (ngl === 'all' || ngl === 'auto' || (typeof ngl === 'string' && /^[0-9]+$/.test(ngl) && Number(ngl) <= 999)) out['ngl'] = String(ngl)
      const fa = oneOf(raw['flashAttn'], ['on', 'off', 'auto'])
      if (fa) out['flashAttn'] = fa
      const context = positiveInt(raw['context'], 4194304)
      if (context) out['context'] = context
      const threads = positiveInt(raw['threads'], 4096)
      if (threads) out['threads'] = threads
      const spec = oneOf(raw['spec'], ['on', 'off'])
      if (spec) out['spec'] = spec
      break
    }
    case 'ollama': {
      const contextLength = positiveInt(raw['contextLength'], 4194304)
      if (contextLength) out['contextLength'] = contextLength
      const fa = oneOf(raw['flashAttention'], ['on', 'off', 'auto'])
      if (fa) out['flashAttention'] = fa
      const kv = oneOf(raw['kvCacheType'], OLLAMA_KV_TYPES)
      if (kv) out['kvCacheType'] = kv
      break
    }
    case 'strata': {
      const spec = positiveInt(raw['spec'], 64)
      if (spec) out['spec'] = spec
      const context = raw['context']
      if (typeof context === 'string' && /^[1-9][0-9]{0,6}k?$/i.test(context.trim())) out['context'] = context.trim().toLowerCase()
      const kv = oneOf(raw['kv'], STRATA_KV_FORMATS)
      if (kv) out['kv'] = kv
      const drafting = oneOf(raw['drafting'], STRATA_DRAFTINGS)
      if (drafting) out['drafting'] = drafting
      const mtp = oneOf(raw['mtp'], STRATA_MTP_VALUES)
      if (mtp) out['mtp'] = mtp
      break
    }
    case 'basalt': {
      // review row 70: la citirea tuning.json managerul nu are modelul
      // (model === undefined): orice valoare documentata trece aici, iar
      // tuneBasalt o filtreaza apoi dupa familia modelului; altfel un kv
      // int8 salvat pentru Qwen4 se pierdea la fiecare citire
      const kv = oneOf(raw['kv'], model === undefined ? BASALT_KV_ALL : basaltKvAccepted(model?.id ?? null))
      if (kv) out['kv'] = kv
      const maxContext = positiveInt(raw['maxContext'], 4194304)
      if (maxContext) out['maxContext'] = maxContext
      const gpu = nonNegativeInt(raw['gpu'], 63)
      if (gpu !== null) out['gpu'] = gpu
      break
    }
    case 'vllm':
      break // niciodata tensionat (row 20: utilizatorul da repository-ul)
  }
  return out
}