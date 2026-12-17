/**
 * Row 17 (setup design §2.1): tipurile wizard-ului de instalare
 * (hardware, motoare, catalog de modele, recomandari, progres). Doar tipuri:
 * fara importuri runtime, sigure pentru main, preload si renderer.
 */

export type EngineId = 'ollama' | 'llamacpp' | 'strata' | 'basalt' | 'vllm'

export interface GpuInfo {
  vendor: 'nvidia' | 'amd' | 'intel' | 'apple' | 'unknown'
  name: string
  /** 0 cand nu se cunoaste; pe Apple Silicon vezi unifiedMiB */
  vramMiB: number
  /** ex. "620.85.02" */
  driver?: string
  /** ex. "8.6", "12.0" */
  computeCap?: string
}

export interface HardwareReport {
  platform: 'linux' | 'win32' | 'darwin'
  arch: string
  cpuModel: string
  cpuCores: number
  totalRamMiB: number
  /** Apple Silicon */
  unifiedMiB?: number
  gpus: GpuInfo[]
  /** Linux, din process.report header */
  glibc?: string
  modelsDir: string
  /** fs.statfs pe modelsDir */
  freeDiskMiB: number
  /** ex. "nvidia-smi not found" */
  notes: string[]
}

export interface EngineStatus {
  id: EngineId
  installed: 'purr' | 'system' | 'none'
  version?: string
  binary?: string
  running: boolean
  baseUrl?: string
  /** row 82 part 5: a 'system' install that purr's own Strata install put
   *  into Strata's standard location (a marker purr wrote); false/absent for
   *  an install found outside purr */
  systemByPurr?: boolean
  /** row 82: the binary is the one the user picked with 'Use an existing
   *  install...' (checked with its documented version/help command) */
  pickedByUser?: boolean
  /** row 34 (C1): purr started this engine itself (the runner registry knows
   *  its children); the manager's Stop button is offered for those children
   *  only. Set by manager.detectWithRunner, never by engines.ts detection. */
  startedByPurr?: boolean
  supported: boolean
  /** ex. "Basalt needs an NVIDIA Blackwell GPU (compute 12.x)" */
  unsupportedReason?: string
}

export type ModelSource =
  | { kind: 'ollama'; tag: string }
  | { kind: 'hf'; repo: string; file: string; sha256: string }
  | { kind: 'strata'; family: string; model: string }

export interface CatalogModel {
  id: string
  engine: EngineId
  label: string
  sizeBytes: number
  /** bugetul de GPU necesar (greutate + headroom) */
  minVramMiB: number
  /** bugetul CPU / unificat necesar */
  minRamMiB: number
  context: number
  /** row 70: contextul maxim antrenat al modelului cand el e cunoscut; cand
   *  lipseste, `context` (cat purr a cerut de la row 19) joaca rol de plafon
   *  pentru tuning. Vezi tuning.ts (cap = maxContext ?? context). */
  maxContext?: number
  /** row 70: true doar cand SI modelul SI build-ul de motor suportă decoding
   *  speculativ (llama.cpp: --spec-type din tools/server/README.md cere fie un
   *  model draft pe care purr nu il livreaza (draft-mtp), fie o metoda n-gram
   *  care nu are nevoie de fisiere extra). Absent/false = fara speculatie. */
  supportsSpec?: boolean
  source: ModelSource
  sourceUrl: string
  /** data ISO cand au fost verificate dimensiunea/hash-ul */
  checkedAt: string
}

/** row 73: the 'about X-Y tok/s' figure shown next to a recommendation. Only
    ever produced from the sourced table src/shared/benchmarks.json (row 73
    item 1); no basis, no estimate (the UI shows nothing then). */
export interface SpeedEstimate {
  low: number
  high: number
  /** 'measured': a published benchmark for this exact card class; 'estimated':
      derived (the research file-size factor, or a memory-bandwidth scaling) */
  basis: 'measured' | 'estimated'
  /** the source URL(s) behind the figure, joined with ' | ' */
  source: string
  /** the date the source was read (YYYY-MM-DD), from the table row */
  date?: string
  /** how the figure was derived, for the info tip */
  note?: string
}

export interface Recommendation {
  engine: EngineId
  model: CatalogModel
  fit: 'gpu' | 'unified' | 'cpu'
  spareMiB: number
  reason: string
  /** row 71 (owner rule 2026-12-16): the one-line why of the owner's rule
   *  ('Strata is the fastest engine for RTX 30 cards'); absent when no
   *  owner rule applies, and the UI then shows reason instead. */
  why?: string
  /** row 73: 'about X-Y tok/s on your GPU' when the benchmark table has a
      basis for this machine, engine and model; absent when it has none. */
  speed?: SpeedEstimate
}

/** row 71 part 2: an 'Other options' entry that does NOT fit: the wizard
 *  shows it disabled with the 'Too large' badge and this reason. */
export interface TooLargeOption {
  engine: EngineId
  model: CatalogModel
  reason: string
}

export interface SetupProgress {
  taskId: string
  kind: 'install-engine' | 'download-model' | 'start-engine'
  phase: 'queued' | 'download' | 'verify' | 'extract' | 'install' | 'start' | 'done' | 'error' | 'cancelled'
  bytesDone?: number
  bytesTotal?: number
  bytesPerSec?: number
  /** row 69: the byte figures are decimal (GB = 1e9, an engine CLI's own
   *  figure); absent = binary (GiB), like the HF and archive downloads */
  bytesSi?: boolean
  /** row 69: a percent (0..100) when the engine prints no sizes */
  percent?: number
  /** row 69: what the step is doing now, in plain words */
  stage?: string
  /** row 69: the current stage has no figure: the earlier bytes/percent are
   *  stale and the bar shows an indeterminate (working) state */
  indeterminate?: boolean
  /** row 69: a failed start in plain words with the action to take
   *  (shared/engineFailure.ts); message keeps the raw error */
  reason?: string
  /** row 69: the step waits for the user (e.g. to install Ollama on a Mac):
   *  no stall notice while it waits */
  waitingForUser?: boolean
  /** row 69: a page the step offers to open (e.g. https://ollama.com/download) */
  openUrl?: string
  message?: string
  /** o linie din output-ul copilului, limitata la 500 de caractere */
  logLine?: string
}

/**
 * Row 76: one finding of the 'Optimize' panel, in plain words. The expected
 * gain carries a number only with a basis (the row 73 estimator); no number
 * without a basis.
 */
export interface OptimizeFinding {
  /** stable kind id; the panel lists one finding per kind per model */
  kind:
    | 'partial-offload' | 'small-context' | 'flash-attention' | 'faster-engine' | 'drafting-off' | 'model-too-large'
    // Strata / Basalt offload (setup/internal/offload.ts)
    | 'low-vram' | 'experts-on-ssd' | 'kv-limit'
  /** the finding in plain words, the expected gain included only with a basis */
  text: string
  /** the exact step for an engine purr does not manage (the env var, flag or
   *  menu in that engine), shown with a copy button; purr never edits the
   *  config of an engine it does not manage */
  step?: { label: string; copyText: string; source: string }
  /** true when 'Apply' on an engine purr manages fixes this finding */
  apply?: boolean
  /** the per-model launch settings 'Apply' saves (setup:tuning:set, the
   *  whole override set: what is saved now plus this change) before the
   *  engine restarts with them; absent: Apply is the row 70 auto-tune */
  tune?: { engine: EngineId; modelId: string; overrides: Record<string, string> }
}

/** Row 76: the 'Switch model' offer - the row 71 recommendation for this
 *  machine, installed through the normal setup flow (setup:download). */
export interface OptimizeSuggestion {
  /** the catalog model id setup:download installs */
  modelId: string
  label: string
  engine: EngineId
  reason: string
  /** where the model runs on this machine (row 71 fit) */
  fit: 'gpu' | 'unified' | 'cpu'
  /** row 73: the sourced speed figure, absent when the table has no basis */
  speed?: SpeedEstimate
  /** row 82 part 2: the model is already on disk (the offer then says Use,
   *  not Install) */
  installed?: boolean
}

/** Row 76: one engine (or an external local server) of the optimize report. */
export interface OptimizeEngineEntry {
  /** a purr engine id (EngineId), or 'lmstudio' / 'openai' for a server purr
   *  does not manage */
  id: string
  label: string
  running: boolean
  installed: 'purr' | 'system' | 'none'
  /** true when purr manages the engine (installed or started by purr):
   *  'Apply' is offered for those only; an engine purr does not manage gets
   *  the exact step with a copy button instead */
  managed: boolean
  baseUrl?: string
  findings: OptimizeFinding[]
  /** the row 71 recommendation for this machine, when one fits */
  suggestion?: OptimizeSuggestion
  /** plain words about what could not be read (an endpoint did not answer) */
  note?: string
  /** row 82: the model the engine serves now, as the engine names it */
  loadedModel?: string
  /** Strata / Basalt: where the model's experts are, drafting and speed,
   *  one plain line of what the engine reported (offload.ts offloadSummary) */
  offloadSummary?: string
}

/** Row 76: the whole report the Optimize panels render from. */
export interface OptimizeReport {
  engines: OptimizeEngineEntry[]
}

/** Row 76: the result of 'Apply' on an engine purr manages. */
export interface ApplyOptimizeResult {
  applied: boolean
  /** why Apply did nothing, in plain words (the row 70 tuning is not
   *  available in this version yet) */
  reason?: string
  /** the restart task, when a restart was started (visible progress) */
  taskId?: string
  /** row 70: the tuned settings the restart launches with, in one line */
  summary?: string
}

/**
 * Row 84 part 2: one row of the model search (the 0.1.4 settings UI is row
 * 83; main side only). The rows merge purr's catalog (every engine, the
 * Strata packs included: the row takes the Strata model list from the
 * catalog's strata entries) with the Hugging Face GGUF repos the Hub search
 * answers.
 */
export interface ModelSearchRow {
  /** the catalog model id, or `hf:<repo>/<file>` for a GGUF file (the id form
       setup:download's custom source uses) */
  id: string
  name: string
  engine: EngineId
  source: ModelSource
  sizeBytes: number
  fits: 'fits' | 'too-large' | 'unknown'
  /** the MiB this machine needs for the model (GPU budget: VRAM, else RAM);
       0 when the size is unknown */
  needsMiB: number
  /** the plain-words verdict (fits, why not, or what could not be read) */
  reason: string
  /** false when purr cannot download this row (no published SHA-256, no
       readable size, an engine this machine does not support, or a pack the
       engine does not run here). A downloadable row goes to setup:download
       as { modelId: id } for a catalog row, { custom: source } for hf:... */
  downloadable: boolean
}

/** Row 84 part 2: the search answer; note carries a plain-words reason when
    the Hugging Face part did not answer (offline or timeout: local rows only). */
export interface ModelSearchResult {
  rows: ModelSearchRow[]
  note?: string
}

/** Rezultatul canalului setup:probe (§2.2): hardware-ul + starea motoarelor. */
export interface SetupProbeResult {
  hardware: HardwareReport
  engines: EngineStatus[]
  /** row 60: settings.modelsDir names a folder main never approved through
   *  the folder picker; hardware.modelsDir is then the default folder purr
   *  uses instead. Absent when there is no custom folder or it is approved. */
  modelsDirUnapproved?: string
}

/**
 * Rezultatul canalele setup:install / setup:download / setup:start (row 19,
 * §2.2): un task pornit in main; progresul si esecurile lui vin pe
 * setup:progress (throttled), anularea pe setup:cancel.
 */
export interface SetupTaskResult {
  taskId: string
}

/**
 * Row 21 (§7 managerul de motoare si modele): un model cunoscut de purr,
 * din catalog sau un fisier GGUF custom deja descarcat in modelsDir.
 * `id`-ul unui fisier custom are forma `hf:<repo>/<fisier>` cand repo-ul e
 * cunoscut (sidecar-ul scris la download) si `hf:local/<fisier>` cand nu e;
 * start/remove il accepta in ambele forme (numai basename-ul conteaza).
 */
export interface LocalModelInfo {
  id: string
  engine: EngineId
  label: string
  sizeBytes: number
  /** true cand fisierul e deja in modelsDir (sau tag-ul exista in Ollama) */
  downloaded: boolean
  /** true cand nu vine din catalog (download custom) */
  custom: boolean
  /** row 82 part 2: the engine serves this model now (Ollama /api/ps,
   *  Strata /v1/models, the llama.cpp/Basalt child purr started) */
  running?: boolean
  /** row 82: purr put this model on disk (a file it downloaded into the
   *  models folder, an Ollama tag purr pulled), so Remove is offered */
  removable?: boolean
  /** row 82: why there is no Remove (plain words), when there is none */
  removeNote?: string
  /** row 82: the file or tag Remove deletes, named in the confirmation */
  fileName?: string
  /** row 86: Strata's on-disk inventory reports this pack's files
   *  incomplete (component_status other than 'present'): the row shows
   *  'Incomplete' and offers no start */
  incomplete?: boolean
  /** row 86: the files Strata reports missing, named in the row's tooltip */
  missingComponents?: string[]
  /** owner 2026-12-17: Strata's inventory lists this model (purr can start
      it by its run config and delete it by the inspect plan) */
  installedByStrata?: boolean
  /** owner 2026-12-17: how Strata's own run config runs a model it set up
      (read-only; strata serve --config uses it as it is) */
  runConfig?: StrataRunConfigView
}

/** The launch values of a Strata run config (strata-<id>.json, written by
    Strata's setup): its engine args and its MTP keys (docs/SETTINGS.md). */
export interface StrataRunConfigView {
  file: string
  /** what the user changed in purr (setup:tuning:set for strata:<id>):
      context, kv, mtp (on/off), spec (MTP tokens); purr starts the model
      from a copy of the run config with these applied */
  overrides?: Record<string, string>
  context?: number
  kv?: string
  spec?: number
  mtp?: string
  drafting?: string
}

/**
 * Row 70 (partea 2): un seting de lansare editabil in panoul 'Advanced'.
 * Doar pentru afisare: valoarea efectiva (auto-tuning + overrides) ca string.
 */
export interface TuningField {
  key: string
  label: string
  value: string
  /** valorile offerite intr-un select; absent = input liber (numar/text) */
  options?: string[]
  /** false cand campul nu are sens pentru acest model (ex. speculatia pe un
   *  model care nu o suportă): afisat doar informativ, nu offered */
  supported?: boolean
}

/**
 * Row 70 (partea 2): setarile cu care purr va lansa un motor, intr-o linie
 * simple ('Tuned for ...') + campurile din panoul 'Advanced'.
 */
export interface EngineTuningPreview {
  engine: EngineId
  /** modelul de catalog pentru care se tuneaza, cand e ales (sinur = motor gol) */
  modelId: string | null
  line: string
  fields: TuningField[]
  /** true cand overrides-urile utilizatorului (nu auto-tuningul) active */
  overridden: boolean
}

/**
 * Row 70 (partea 2): overrides-urile de lansare per motor + model, tinute in
 * <enginesDir>/tuning.json. Doar cheile documentate ale motorului sunt
 * pastrate (normalizeTuningOverrides din tuning.ts le valideza la scriere).
 */
export interface EngineTuningOverrideSet {
  engine: EngineId
  modelId: string
  overrides: Record<string, string>
}